import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";

const mocks = vi.hoisted(() => ({ fetchAllScoreboard: vi.fn() }));

vi.mock("@/lib/espn", () => ({ fetchAllScoreboard: mocks.fetchAllScoreboard }));

import { GET } from "./route";

function globalLiveFixture(overrides: Partial<FixtureLite> = {}): FixtureLite {
  return {
    id: "global-event-1",
    leagueSlug: "all",
    competitionSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00.000Z",
    state: "in",
    statusDetail: "2nd Half",
    venue: null,
    neutralSite: false,
    home: {
      id: "home-1", name: "Arsenal", shortName: "Arsenal", abbrev: "ARS",
      logo: null, color: null, score: "1", homeAway: "home",
    },
    away: {
      id: "away-1", name: "Chelsea", shortName: "Chelsea", abbrev: "CHE",
      logo: null, color: null, score: "0", homeAway: "away",
    },
    ...overrides,
  };
}

beforeEach(() => {
  mocks.fetchAllScoreboard.mockReset();
});

describe("GET /api/live", () => {
  it("returns live fixtures with the league slug needed by source coverage gates", async () => {
    mocks.fetchAllScoreboard.mockResolvedValue([globalLiveFixture()]);

    const response = await GET();
    const body = await response.json() as { live: FixtureLite[]; liveCount: number };

    expect(response.status).toBe(200);
    expect(body.liveCount).toBe(1);
    expect(body.live[0]).toMatchObject({
      id: "global-event-1",
      leagueSlug: "eng.1",
      competitionSlug: "eng.1",
    });
  });

  it("preserves the special global slug for an unrecognized season", async () => {
    mocks.fetchAllScoreboard.mockResolvedValue([
      globalLiveFixture({ competitionSlug: undefined, leagueSlug: "all" }),
    ]);

    const response = await GET();
    const body = await response.json() as { live: FixtureLite[] };

    expect(body.live[0].leagueSlug).toBe("all");
  });

  it("reports an upstream outage rather than a successful empty live feed", async () => {
    mocks.fetchAllScoreboard.mockResolvedValue(null);

    const response = await GET();
    const body = await response.json() as { error: string };

    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.error).toContain("temporarily unavailable");
  });
});
