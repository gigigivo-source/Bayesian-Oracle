import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";

const mocks = vi.hoisted(() => ({
  attachFixtureCrests: vi.fn(),
  fetchAllScoreboard: vi.fn(),
  fetchOpenfootballFixturesInRange: vi.fn(),
}));

vi.mock("@/lib/espn", () => ({
  fetchAllScoreboard: mocks.fetchAllScoreboard,
  fetchOpenfootballFixturesInRange: mocks.fetchOpenfootballFixturesInRange,
}));

vi.mock("@/lib/crests", () => ({
  attachFixtureCrests: mocks.attachFixtureCrests,
}));

import { GET } from "./route";

function fixture(overrides: Partial<FixtureLite> = {}): FixtureLite {
  return {
    id: "global-event-1",
    leagueSlug: "all",
    competitionSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-13T15:00:00.000Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    neutralSite: false,
    home: {
      id: "home-1", name: "Arsenal", shortName: "Arsenal", abbrev: "ARS",
      logo: null, color: null, score: null, homeAway: "home",
    },
    away: {
      id: "away-1", name: "Chelsea", shortName: "Chelsea", abbrev: "CHE",
      logo: null, color: null, score: null, homeAway: "away",
    },
    ...overrides,
  };
}

function clearTopSnapshot(): void {
  const globals = globalThis as typeof globalThis & {
    __gigiTopSnapshot?: { at: number; payload: unknown } | null;
    __gigiTopInFlight?: Promise<unknown> | null;
  };
  globals.__gigiTopSnapshot = null;
  globals.__gigiTopInFlight = null;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
  clearTopSnapshot();
  mocks.fetchAllScoreboard.mockReset().mockResolvedValue([]);
  mocks.fetchOpenfootballFixturesInRange.mockReset().mockResolvedValue([]);
  mocks.attachFixtureCrests.mockReset().mockImplementation(async (fixtures: FixtureLite[]) =>
    fixtures.map((row) => ({
      ...row,
      home: { ...row.home, logo: row.home.logo ?? `https://crest.test/${row.home.name}` },
      away: { ...row.away, logo: row.away.logo ?? `https://crest.test/${row.away.name}` },
    })),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/top", () => {
  it("uses one global scoreboard per date and maps the season slug to the league block", async () => {
    mocks.fetchAllScoreboard.mockImplementation(async (day: string) =>
      day === "20261213" ? [fixture()] : [],
    );

    const response = await GET();
    const body = await response.json() as {
      featured: Array<{ slug: string; upcoming: FixtureLite[] }>;
      sourceDiagnostics: {
        status: string;
        requestedDays: number;
        successfulDays: number;
        fixturesReceived: number;
        fixturesMapped: number;
      };
    };
    const premierLeague = body.featured.find((league) => league.slug === "eng.1");

    expect(response.status).toBe(200);
    expect(mocks.fetchAllScoreboard).toHaveBeenCalledTimes(9);
    expect(body.featured.slice(0, 5).map((league) => league.slug)).toEqual([
      "eng.1", "esp.1", "ger.1", "ita.1", "fra.1",
    ]);
    expect(premierLeague?.upcoming).toHaveLength(1);
    expect(premierLeague?.upcoming[0]).toMatchObject({
      leagueSlug: "eng.1",
      id: "global-event-1",
      home: { logo: "https://crest.test/Arsenal" },
      away: { logo: "https://crest.test/Chelsea" },
    });
    expect(mocks.attachFixtureCrests).toHaveBeenCalledTimes(1);
    expect(body.sourceDiagnostics).toMatchObject({
      status: "available",
      requestedDays: 9,
      successfulDays: 9,
      fixturesReceived: 1,
      fixturesMapped: 1,
    });
  });

  it("returns live cards with the Big Five pinned in the requested order", async () => {
    const liveMatches = [
      ["fra.1", "Ligue 1", "2026-12-12T10:00:00.000Z"],
      ["ita.1", "Serie A", "2026-12-12T12:00:00.000Z"],
      ["ger.1", "Bundesliga", "2026-12-12T14:00:00.000Z"],
      ["esp.1", "LaLiga", "2026-12-12T16:00:00.000Z"],
      ["eng.1", "Premier League", "2026-12-12T18:00:00.000Z"],
    ].map(([slug, leagueName, date]) => fixture({
      id: `live-${slug}`,
      leagueSlug: "all",
      competitionSlug: slug,
      leagueName,
      date,
      state: "in",
    }));
    mocks.fetchAllScoreboard.mockImplementation(async (day: string) =>
      day === "20261212" ? liveMatches : [],
    );

    const response = await GET();
    const body = await response.json() as { live: FixtureLite[] };

    expect(body.live.map((match) => match.leagueSlug)).toEqual([
      "eng.1", "esp.1", "ger.1", "ita.1", "fra.1",
    ]);
  });

  it("reports partial ESPN date failures while retaining successful-day fixtures", async () => {
    mocks.fetchAllScoreboard.mockImplementation(async (day: string) => {
      if (day === "20261212") return null;
      if (day === "20261213") return [fixture()];
      return [];
    });

    const response = await GET();
    const body = await response.json() as {
      featured: Array<{ slug: string; upcoming: FixtureLite[] }>;
      sourceDiagnostics: { status: string; successfulDays: number; unavailableDays: string[] };
    };

    expect(body.sourceDiagnostics).toMatchObject({
      status: "partial",
      successfulDays: 8,
      unavailableDays: ["20261212"],
    });
    expect(body.featured.find((league) => league.slug === "eng.1")?.upcoming).toHaveLength(1);
  });

  it("does not cache an all-ESPN outage as an empty snapshot", async () => {
    mocks.fetchAllScoreboard.mockResolvedValue(null);

    const first = await GET();
    const firstBody = await first.json() as { sourceDiagnostics: { status: string } };
    const second = await GET();
    const secondBody = await second.json() as { sourceDiagnostics: { status: string } };

    expect(firstBody.sourceDiagnostics.status).toBe("unavailable");
    expect(secondBody.sourceDiagnostics.status).toBe("unavailable");
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(mocks.fetchAllScoreboard).toHaveBeenCalledTimes(18);
  });
});
