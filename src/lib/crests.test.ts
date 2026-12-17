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
 * Crest resolution order and, more importantly, its failure mode.
 *
 * The bug this guards: 778 team slots in a 7-day window, one TheSportsDB lookup
 * each, against a 30-request/minute free tier — a 101-second stall producing
 * zero crests. The contract now is that crests are cosmetic: resolution may
 * return "no crest", but it must never make the fixtures page slow.
 */

const realFetch = globalThis.fetch;
const savedKey = process.env.API_FOOTBALL_KEY;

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

describe("identity coverage on a realistic feed", () => {
  // These are the exact strings openfootball serves for a 7-day window. The
  // point of the identity map is that a real feed needs ZERO crest requests.
  const REAL_FEED_NAMES = [
    "Arsenal FC", "Tottenham Hotspur FC", "Brighton & Hove Albion FC",
    "Newcastle United FC", "Leeds United FC", "Ipswich Town FC",
    "1. FSV Mainz 05", "Bologna 1909", "US Sassuolo Calcio", "Cagliari Calcio",
    "FC Internazionale Milano", "Olympique de Marseille", "Stade Rennais FC 1901",
    "RCD Espanyol de Barcelona", "Real Betis Balompié", "CA Osasuna",
  ];

  beforeEach(() => {
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  it("resolves every team in the sample without a single network call", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const out = await resolveCrests(
      REAL_FEED_NAMES.map((name) => ({ name, leagueSlug: "eng.1" })),
      { allowTheSportsDb: false },
    );

    const unresolved = [...out.entries()].filter(([, r]) => !r.url).map(([k]) => k);
    expect(unresolved).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("attachFixtureCrests", () => {
  beforeEach(() => {
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  it("fills missing fixture crests from the identity map without network requests", async () => {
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

    expect(enriched.home.logo).toContain("/arsenal/");
    expect(enriched.away.logo).toContain("/chelsea/");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns crest results for provider spelling aliases used in one feed", async () => {
    const results = await resolveCrests([
      { name: "Arsenal FC", leagueSlug: "eng.1" },
      { name: "Arsenal", leagueSlug: "eng.1" },
    ], { allowTheSportsDb: false });

    expect(results.get("Arsenal FC")?.url).toContain("/arsenal/");
    expect(results.get("Arsenal")?.url).toContain("/arsenal/");
  });
});

describe("resolveCrest", () => {
  beforeEach(() => {
    vi.resetModules();
    resetCrestCaches();
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.FOOTBALL_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.API_FOOTBALL_KEY;
    else process.env.API_FOOTBALL_KEY = savedKey;
  });

  it("resolves a known team with NO network request at all", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const result = await resolveCrest("Arsenal FC", "eng.1");
    expect(result.source).toBe("identity");
    expect(result.url).toContain("arsenal");
    expect(spy).not.toHaveBeenCalled();
  });

  it("matches a known team through the legal-suffix noise", async () => {
    const result = await resolveCrest("Manchester United FC", "eng.1");
    expect(result.source).toBe("identity");
    expect(result.url).toContain("manchester-united");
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
    delete process.env.FOOTBALL_API_KEY;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (savedKey === undefined) delete process.env.API_FOOTBALL_KEY;
    else process.env.API_FOOTBALL_KEY = savedKey;
  });

  it("deduplicates teams before resolving", async () => {
    // 200 slots but only 4 distinct teams — this is the 778 -> ~170 fix.
    const teams = Array.from({ length: 200 }, (_, i) => ({
      name: ["Arsenal FC", "Chelsea FC", "Liverpool FC", "Everton FC"][i % 4],
      leagueSlug: "eng.1",
    }));

    const spy = vi.spyOn(globalThis, "fetch");
    const out = await resolveCrests(teams, { allowTheSportsDb: false });

    expect(out.size).toBe(4);
    expect(spy).not.toHaveBeenCalled(); // all four are in the identity map
  });

  it("caps how many TheSportsDB lookups a single call will make", async () => {
    // The resolver deliberately spaces TheSportsDB calls 3s apart to stay under
    // the free tier's 30/min. Use fake timers so the test asserts the CAP
    // without actually waiting for it.
    vi.useFakeTimers();
    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls++;
      return json({ teams: [{ strBadge: "https://r2.thesportsdb.com/b.png" }] });
    }) as unknown as typeof fetch;

    const teams = Array.from({ length: 20 }, (_, i) => ({
      name: `Obscure Town ${i}`,
      leagueSlug: "eng.1",
    }));

    const pending = resolveCrests(teams, { maxLookups: 3 });
    // Drive the pacing timers. Each lookup waits out its throttle slot.
    await vi.advanceTimersByTimeAsync(60_000);
    const out = await pending;
    vi.useRealTimers();

    expect(calls).toBe(3); // the cap, not 20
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
