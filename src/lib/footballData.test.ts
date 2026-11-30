import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { getStandingsResult, hasFootballDataCompetition } from "./footballData";

/**
 * These tests pin the standings contract that was silently broken:
 * /api/standings never called football-data.org at all, and the client that
 * *could* have called it swallowed every failure into `null`. Both are covered
 * here so a working key can never quietly produce an empty table again.
 */

function mockFetchOnce(response: Partial<Response> & { jsonBody?: unknown }) {
  const json = vi.fn().mockResolvedValue(response.jsonBody);
  return {
    ok: response.ok ?? true,
    status: response.status ?? 200,
    headers: new Headers(),
    json,
  } as unknown as Response;
}

describe("hasFootballDataCompetition", () => {
  it("knows the big-5 leagues", () => {
    for (const slug of ["eng.1", "esp.1", "ger.1", "ita.1", "fra.1"]) {
      expect(hasFootballDataCompetition(slug)).toBe(true);
    }
  });

  it("rejects a slug football-data.org does not cover", () => {
    expect(hasFootballDataCompetition("mex.1")).toBe(false);
  });
});

describe("getStandingsResult", () => {
  const originalKey = process.env.FOOTBALL_DATA_KEY;

  beforeEach(() => {
    process.env.FOOTBALL_DATA_KEY = "test-key";
    vi.restoreAllMocks();
  });

  afterEach(() => {
    if (originalKey === undefined) delete process.env.FOOTBALL_DATA_KEY;
    else process.env.FOOTBALL_DATA_KEY = originalKey;
  });

  it("maps a real table into the row shape the UI renders", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({
        jsonBody: {
          standings: [
            {
              type: "TOTAL",
              table: [
                {
                  position: 1,
                  team: { name: "Arsenal FC", crest: "https://crests.football-data.org/57.png" },
                  playedGames: 12,
                  won: 9,
                  draw: 2,
                  lost: 1,
                  goalsFor: 28,
                  goalsAgainst: 10,
                  goalDifference: 18,
                  points: 29,
                  form: "W,W,D,W,W",
                },
              ],
            },
          ],
        },
      }),
    );

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toMatchObject({
      position: 1,
      team: "Arsenal FC",
      teamLogo: "https://crests.football-data.org/57.png",
      played: 12,
      won: 9,
      draw: 2,
      lost: 1,
      goalsFor: 28,
      goalsAgainst: 10,
      goalDifference: 18,
      points: 29,
      form: "W,W,D,W,W",
    });
  });

  it("picks the TOTAL table, not the first group table", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({
        jsonBody: {
          standings: [
            { type: "GROUP_STAGE", table: [{ position: 1, team: { name: "Group A Winner" }, playedGames: 3, won: 3, draw: 0, lost: 0, goalsFor: 5, goalsAgainst: 1, goalDifference: 4, points: 9 }] },
            { type: "TOTAL", table: [{ position: 1, team: { name: "Real Winner" }, playedGames: 38, won: 28, draw: 6, lost: 4, goalsFor: 90, goalsAgainst: 30, goalDifference: 60, points: 90 }] },
          ],
        },
      }),
    );

    const result = await getStandingsResult("uefa.champions");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data[0].team).toBe("Real Winner");
  });

  it("drops a malformed crest instead of emitting a broken image URL", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({
        jsonBody: {
          standings: [
            { type: "TOTAL", table: [{ position: 2, team: { name: "Chelsea FC", crest: "not-a-url" }, playedGames: 12, won: 5, draw: 3, lost: 4, goalsFor: 20, goalsAgainst: 18, goalDifference: 2, points: 18 }] },
          ],
        },
      }),
    );

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data[0].teamLogo).toBeNull();
  });

  it("surfaces a 401 as an invalid key, not as an empty table", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({
        ok: false,
        status: 401,
        jsonBody: { message: "Your API token is invalid.", errorCode: 400 },
      }),
    );

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(401);
    expect(result.reason).toContain("FOOTBALL_DATA_KEY");
    expect(result.reason).toContain("401");
    expect(result.upstreamMessage).toBe("Your API token is invalid.");
  });

  it("surfaces a 429 as a rate limit with the free-tier ceiling", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({ ok: false, status: 429, jsonBody: {} }),
    );

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("429");
    expect(result.reason).toContain("10 requests/minute");
  });

  it("surfaces a network failure with status 0", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("getaddrinfo ENOTFOUND"));

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(0);
    expect(result.reason).toContain("Could not reach");
  });

  it("reports a missing key without making a request", async () => {
    delete process.env.FOOTBALL_DATA_KEY;
    const spy = vi.spyOn(globalThis, "fetch");

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("FOOTBALL_DATA_KEY is not set");
    expect(spy).not.toHaveBeenCalled();
  });

  it("returns an empty table (ok) when upstream genuinely has none", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({ jsonBody: { standings: [] } }),
    );

    const result = await getStandingsResult("eng.1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual([]);
  });

  it("never sends a season parameter", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      mockFetchOnce({ jsonBody: { standings: [] } }),
    );

    await getStandingsResult("eng.1");

    const calledUrl = String(spy.mock.calls[0][0]);
    expect(calledUrl).not.toContain("season=");
    expect(calledUrl).toContain("/competitions/PL/standings");
  });
});
