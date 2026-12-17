import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchTheOddsApiBookPrices } from "./theOddsApiMarket";

const { fetchLeagueRealOdds } = vi.hoisted(() => ({
  fetchLeagueRealOdds: vi.fn(),
}));

vi.mock("@/lib/va/realOddsFetcher", () => ({
  fetchLeagueRealOdds,
  fixtureKickoffsMatch: (requested: unknown, quoted: unknown) => {
    const requestedMs = requested instanceof Date
      ? requested.getTime()
      : typeof requested === "string" || typeof requested === "number"
        ? new Date(requested).getTime()
        : Number.NaN;
    const quotedMs = quoted instanceof Date
      ? quoted.getTime()
      : typeof quoted === "string" || typeof quoted === "number"
        ? new Date(quoted).getTime()
        : Number.NaN;
    return Number.isFinite(requestedMs) && Number.isFinite(quotedMs) &&
      Math.abs(requestedMs - quotedMs) <= 6 * 60 * 60 * 1000;
  },
}));

afterEach(() => {
  vi.clearAllMocks();
});

describe("The Odds API fixture market bridge", () => {
  it("does not query the provider when the league or fixture identity is missing", async () => {
    await expect(fetchTheOddsApiBookPrices("", "Arsenal", "Chelsea")).resolves.toEqual([]);
    await expect(fetchTheOddsApiBookPrices("eng.1", "", "Chelsea")).resolves.toEqual([]);
    expect(fetchLeagueRealOdds).not.toHaveBeenCalled();
  });

  it("keeps complete, exact-fixture book lines and passes the kickoff to the cached fetcher", async () => {
    fetchLeagueRealOdds.mockResolvedValue([
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Home", odds: 2.1 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Draw", odds: 3.5 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Away", odds: 3.8 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Book B", marketLabel: "h2h", line: null, selection: "Home", odds: 2.2 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Book B", marketLabel: "h2h", line: null, selection: "Draw", odds: 3.4 },
      // Book B's missing Away price means it cannot be used as a complete line.
      { fixtureHome: "Arsenal", fixtureAway: "Liverpool", fixtureKickoff: "2026-12-12T15:00:00.000Z", bookmaker: "Other Fixture", marketLabel: "h2h", line: null, selection: "Away", odds: 3.1 },
    ]);

    const prices = await fetchTheOddsApiBookPrices(
      "eng.1",
      "Arsenal",
      "Chelsea",
      "2026-12-12T15:00:00.000Z",
    );

    expect(prices).toEqual([
      { bookmaker: "Book A", home: 2.1, draw: 3.5, away: 3.8 },
    ]);
    expect(fetchLeagueRealOdds).toHaveBeenCalledWith(
      "eng.1",
      new Date("2026-12-12T15:00:00.000Z"),
      false,
    );
  });

  it("fails soft and rejects an invalid kickoff without retrying a different source", async () => {
    await expect(fetchTheOddsApiBookPrices("eng.1", "Arsenal", "Chelsea", "not-a-date"))
      .resolves.toEqual([]);
    expect(fetchLeagueRealOdds).not.toHaveBeenCalled();

    await expect(fetchTheOddsApiBookPrices("eng.1", "Arsenal", "Chelsea"))
      .resolves.toEqual([]);
    expect(fetchLeagueRealOdds).not.toHaveBeenCalled();

    fetchLeagueRealOdds.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(fetchTheOddsApiBookPrices("eng.1", "Arsenal", "Chelsea", "2026-12-12T15:00:00Z"))
      .resolves.toEqual([]);
    expect(fetchLeagueRealOdds).toHaveBeenCalledTimes(1);
  });
});
