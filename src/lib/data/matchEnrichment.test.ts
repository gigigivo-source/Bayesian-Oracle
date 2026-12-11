import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "../espn";

const providers = vi.hoisted(() => ({
  bestPriceFor: vi.fn(),
  fetchLeagueRealOdds: vi.fn(),
  getOddsApiKey: vi.fn(),
  sportKeyForLeague: vi.fn(),
  teamNamesMatch: vi.fn((a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()),
  ttlForLeague: vi.fn(),
  fetchOddsForEvent: vi.fn(),
  isBzzoiroConfigured: vi.fn(),
  resolveBzzoiroEvent: vi.fn(),
  fetchEventDetail: vi.fn(),
  fetchMatchTeamXg: vi.fn(),
  fetchMatchXg: vi.fn(),
  fetchApiFootballOddsWithPricesForMatch: vi.fn(),
}));

vi.mock("../va/realOddsFetcher", () => ({
  bestPriceFor: providers.bestPriceFor,
  fetchLeagueRealOdds: providers.fetchLeagueRealOdds,
  getOddsApiKey: providers.getOddsApiKey,
  sportKeyForLeague: providers.sportKeyForLeague,
  teamNamesMatch: providers.teamNamesMatch,
  ttlForLeague: providers.ttlForLeague,
}));
vi.mock("../va/oddsFetcher", () => ({
  fetchOddsForEvent: providers.fetchOddsForEvent,
  isBzzoiroConfigured: providers.isBzzoiroConfigured,
  resolveBzzoiroEvent: providers.resolveBzzoiroEvent,
}));
vi.mock("../va/xgFetcher", () => ({
  fetchEventDetail: providers.fetchEventDetail,
  fetchMatchTeamXg: providers.fetchMatchTeamXg,
  fetchMatchXg: providers.fetchMatchXg,
}));
vi.mock("./sources/apiFootball", () => ({
  fetchApiFootballOddsWithPricesForMatch: providers.fetchApiFootballOddsWithPricesForMatch,
}));

import {
  __clearMatchEnrichmentCachesForTests,
  americanOddsFromDecimal,
  fetchRealMatchEnrichment,
  mergeMarketOdds,
  missingOddsSides,
  MIN_BZZOIRO_XG_SAMPLES,
} from "./matchEnrichment";

function fixture(): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`, name, shortName: name, abbrev: side === "home" ? "ARS" : "CHE",
    logo: null, color: null, score: null, homeAway: side,
  });
  return {
    id: "epl-upcoming-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-12T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Arsenal"),
    away: team("away", "Chelsea"),
    neutralSite: false,
  };
}

beforeEach(() => {
  __clearMatchEnrichmentCachesForTests();
  for (const provider of Object.values(providers)) provider.mockReset();
  providers.sportKeyForLeague.mockReturnValue("soccer_epl");
  providers.getOddsApiKey.mockImplementation(() =>
    process.env.THE_ODDS_API_KEY?.trim() || process.env.ODDS_API_KEY?.trim() || "",
  );
  providers.ttlForLeague.mockReturnValue(24 * 60 * 60_000);
  providers.fetchLeagueRealOdds.mockResolvedValue([]);
  providers.bestPriceFor.mockReturnValue(null);
  providers.isBzzoiroConfigured.mockReturnValue(false);
  providers.resolveBzzoiroEvent.mockResolvedValue({
    eventId: null, status: "no-events", eventsInRange: 0, relatedInRange: 0, toleranceDays: 5,
  });
  providers.fetchOddsForEvent.mockResolvedValue([]);
  providers.fetchEventDetail.mockResolvedValue(null);
  providers.fetchMatchTeamXg.mockResolvedValue({ home: null, away: null });
  providers.fetchMatchXg.mockResolvedValue(null);
  providers.fetchApiFootballOddsWithPricesForMatch.mockResolvedValue({ odds: null, marketPrices: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("real match source enrichment", () => {
  it("converts decimal odds and preserves first-wins source lineage per outcome", () => {
    expect(americanOddsFromDecimal(2.5)).toBe(150);
    expect(americanOddsFromDecimal(1.5)).toBe(-200);
    expect(americanOddsFromDecimal(1)).toBeNull();

    const merged = mergeMarketOdds(
      { homeML: 120, drawML: null, awayML: null, provider: "ESPN" },
      { homeML: 140, drawML: 250, awayML: 310, provider: "The Odds API" },
    );
    expect(merged).toEqual({
      homeML: 120,
      drawML: 250,
      awayML: 310,
      provider: "ESPN + The Odds API",
    });
    expect(missingOddsSides(merged)).toEqual([]);
  });

  it("accepts THE_ODDS_API_KEY for live market enrichment", async () => {
    vi.stubEnv("THE_ODDS_API_KEY", "named-key");
    vi.stubEnv("ODDS_API_KEY", "");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "");
    providers.fetchLeagueRealOdds.mockResolvedValue([]);

    const result = await fetchRealMatchEnrichment(fixture(), null, { needXg: false, needOdds: true });

    expect(providers.fetchLeagueRealOdds).toHaveBeenCalledTimes(1);
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "The Odds API", status: "no-data",
    }));
  });

  it("uses The Odds API first and skips lower-priority odds sources when all 1X2 outcomes resolve", async () => {
    vi.stubEnv("ODDS_API_KEY", "test-key");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "");
    providers.fetchLeagueRealOdds.mockResolvedValue([{ fixtureHome: "Arsenal", fixtureAway: "Chelsea" }]);
    providers.bestPriceFor.mockImplementation((_rows, _home, _away, _market, selection: string) => {
      if (selection === "Arsenal Win") return { odds: 2.2, bookmaker: "Pinnacle" };
      if (selection === "Draw") return { odds: 3.4, bookmaker: "Pinnacle" };
      if (selection === "Chelsea Win") return { odds: 3.6, bookmaker: "Pinnacle" };
      return null;
    });

    const result = await fetchRealMatchEnrichment(fixture(), null, { needXg: false, needOdds: true });

    expect(providers.fetchLeagueRealOdds).toHaveBeenCalledWith(
      "eng.1", expect.any(Date), false, { usePersistentCache: false },
    );
    expect(result.odds).toEqual({ homeML: 120, drawML: 240, awayML: 260, provider: "The Odds API" });
    expect(result.attempts).toEqual([
      expect.objectContaining({ field: "odds", source: "The Odds API", status: "used" }),
    ]);
    expect(providers.fetchApiFootballOddsWithPricesForMatch).not.toHaveBeenCalled();
    expect(providers.resolveBzzoiroEvent).not.toHaveBeenCalled();
  });

  it("retains per-book The Odds API quotes when a caller requests market prices", async () => {
    vi.stubEnv("ODDS_API_KEY", "test-key");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "");
    providers.fetchLeagueRealOdds.mockResolvedValue([
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Pinnacle", marketLabel: "h2h", line: null, selection: "Home", odds: 2.35 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Pinnacle", marketLabel: "h2h", line: null, selection: "Draw", odds: 3.4 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Bet365", marketLabel: "totals", line: 2.5, selection: "Over", odds: 2.08 },
      { fixtureHome: "Other", fixtureAway: "Teams", bookmaker: "Pinnacle", marketLabel: "totals", line: 2.5, selection: "Over", odds: 1.9 },
    ]);

    const result = await fetchRealMatchEnrichment(fixture(), null, {
      needXg: false,
      needOdds: true,
      includeMarketPrices: true,
    });

    expect(result.marketPrices).toEqual([
      { source: "The Odds API", bookmaker: "Pinnacle", marketLabel: "h2h", selection: "Home", line: null, decimalOdds: 2.35 },
      { source: "The Odds API", bookmaker: "Pinnacle", marketLabel: "h2h", selection: "Draw", line: null, decimalOdds: 3.4 },
      { source: "The Odds API", bookmaker: "Bet365", marketLabel: "totals", selection: "Over", line: 2.5, decimalOdds: 2.08 },
    ]);
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "The Odds API", status: "used",
    }));
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "API-Football", status: "skipped", detail: expect.stringContaining("not configured"),
    }));
  });

  it("collects API-Football bookmaker quotes even after another source filled 1X2", async () => {
    vi.stubEnv("ODDS_API_KEY", "test-key");
    vi.stubEnv("API_FOOTBALL_KEY", "test-key");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "");
    providers.fetchLeagueRealOdds.mockResolvedValue([
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Pinnacle", marketLabel: "h2h", line: null, selection: "Home", odds: 2.2 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Pinnacle", marketLabel: "h2h", line: null, selection: "Draw", odds: 3.4 },
      { fixtureHome: "Arsenal", fixtureAway: "Chelsea", bookmaker: "Pinnacle", marketLabel: "h2h", line: null, selection: "Away", odds: 3.6 },
    ]);
    providers.bestPriceFor.mockImplementation((_rows, _home, _away, _market, selection: string) => {
      if (selection === "Arsenal Win") return { odds: 2.2, bookmaker: "Pinnacle" };
      if (selection === "Draw") return { odds: 3.4, bookmaker: "Pinnacle" };
      if (selection === "Chelsea Win") return { odds: 3.6, bookmaker: "Pinnacle" };
      return null;
    });
    providers.fetchApiFootballOddsWithPricesForMatch.mockResolvedValue({
      odds: null,
      marketPrices: [{
        bookmaker: "Book A", marketLabel: "h2h", selection: "Home", line: null, decimalOdds: 2.4,
      }],
    });

    const result = await fetchRealMatchEnrichment(fixture(), null, {
      needXg: false,
      needOdds: true,
      includeMarketPrices: true,
    });

    expect(providers.fetchApiFootballOddsWithPricesForMatch).toHaveBeenCalledTimes(1);
    expect(result.marketPrices).toContainEqual({
      source: "API-Football", bookmaker: "Book A", marketLabel: "h2h",
      selection: "Home", line: null, decimalOdds: 2.4,
    });
    expect(result.attempts).toContainEqual(expect.objectContaining({
      source: "API-Football", status: "used",
    }));
  });

  it("falls through to Bzzoiro consensus odds and sampled xG when higher-priority odds are not configured", async () => {
    vi.stubEnv("ODDS_API_KEY", "");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "test-key");
    providers.isBzzoiroConfigured.mockReturnValue(true);
    providers.resolveBzzoiroEvent.mockResolvedValue({
      eventId: "bzz-5544", status: "resolved", eventsInRange: 16, relatedInRange: 1, toleranceDays: 2,
    });
    providers.fetchEventDetail.mockResolvedValue({ homeTeamId: 11, awayTeamId: 22 });
    providers.fetchMatchTeamXg.mockResolvedValue({
      home: { teamId: 11, xgFor: 1.6, xgAgainst: 0.8, samples: 5 },
      away: { teamId: 22, xgFor: 1.1, xgAgainst: 1.4, samples: 4 },
    });
    providers.fetchOddsForEvent.mockResolvedValue([
      { bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Arsenal", outcome: "HOME", odds: 2.2 },
      { bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Draw", outcome: "DRAW", odds: 3.3 },
      { bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Chelsea", outcome: "AWAY", odds: 3.6 },
      { bookmaker: "Consensus", marketLabel: "over_under_25", line: 2.5, selection: "under", outcome: "under", odds: 1.95 },
      { bookmaker: "Consensus", marketLabel: "total_corners", line: 9.5, selection: "over", outcome: "over", odds: 2.05 },
    ]);

    const result = await fetchRealMatchEnrichment(fixture(), null, { needXg: true, needOdds: true });

    expect(MIN_BZZOIRO_XG_SAMPLES).toBe(3);
    expect(result.xg?.data).toEqual({ homeXG: 1.5, awayXG: 0.95 });
    expect(result.xg?.source).toBe("bzzoiro-team-avg");
    expect(result.xg?.homeSamples).toBe(4);
    expect(result.xg?.awaySamples).toBe(4);
    expect(result.xg?.sourceAttempts?.some((attempt) => attempt.status === "used")).toBe(true);
    expect(result.odds).toEqual({
      homeML: 120, drawML: 230, awayML: 260, provider: "Bzzoiro (Consensus)",
    });
    expect(result.marketPrices).toEqual([
      { source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Home", decimalOdds: 2.2 },
      { source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Draw", decimalOdds: 3.3 },
      { source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "1x2", line: null, selection: "Away", decimalOdds: 3.6 },
      { source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "over_under_25", line: 2.5, selection: "Under", decimalOdds: 1.95 },
      { source: "Bzzoiro", bookmaker: "Consensus", marketLabel: "total_corners", line: 9.5, selection: "Over", decimalOdds: 2.05 },
    ]);
    expect(result.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "The Odds API", status: "skipped" }),
      expect.objectContaining({ source: "API-Football", status: "skipped" }),
      expect.objectContaining({ field: "xg", source: "Bzzoiro", status: "used" }),
      expect.objectContaining({ field: "odds", source: "Bzzoiro", status: "used" }),
    ]));
  });

  it("forwards the match deadline signal through the short-timeout VA fallbacks", async () => {
    vi.stubEnv("THE_ODDS_API_KEY", "odds-key");
    vi.stubEnv("ODDS_API_KEY", "");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "bzzoiro-key");
    providers.isBzzoiroConfigured.mockReturnValue(true);
    providers.resolveBzzoiroEvent.mockResolvedValue({
      eventId: "bzz-5546", status: "resolved", eventsInRange: 1, relatedInRange: 1, toleranceDays: 2,
    });
    providers.fetchEventDetail.mockResolvedValue({ homeTeamId: 11, awayTeamId: 22 });
    providers.fetchMatchTeamXg.mockResolvedValue({ home: null, away: null });
    providers.fetchOddsForEvent.mockResolvedValue([]);

    const controller = new AbortController();
    await fetchRealMatchEnrichment(fixture(), null, {
      needXg: true,
      needOdds: true,
      signal: controller.signal,
    });

    expect(providers.fetchLeagueRealOdds).toHaveBeenCalledWith(
      "eng.1",
      expect.any(Date),
      false,
      expect.objectContaining({ usePersistentCache: false, signal: controller.signal }),
    );
    expect(providers.resolveBzzoiroEvent).toHaveBeenCalledWith(
      expect.objectContaining({ date: fixture().date }),
      controller.signal,
    );
    expect(providers.fetchEventDetail).toHaveBeenCalledWith("bzz-5546", controller.signal);
    expect(providers.fetchMatchTeamXg).toHaveBeenCalledWith(11, 22, 5, controller.signal);
    expect(providers.fetchOddsForEvent).toHaveBeenCalledWith("bzz-5546", controller.signal);
  });

  it("records exactly which rolling xG averages met the sample threshold", async () => {
    vi.stubEnv("BZOOIRO_KEY", "test-key");
    providers.isBzzoiroConfigured.mockReturnValue(true);
    providers.resolveBzzoiroEvent.mockResolvedValue({
      eventId: "bzz-5545", status: "resolved", eventsInRange: 1, relatedInRange: 1, toleranceDays: 2,
    });
    providers.fetchEventDetail.mockResolvedValue({ homeTeamId: 11, awayTeamId: 22 });
    providers.fetchMatchTeamXg.mockResolvedValue({
      home: { teamId: 11, xgFor: 1.6, xgAgainst: 0.7, samples: 5 },
      away: { teamId: 22, xgFor: 0.9, xgAgainst: 1.4, samples: 2 },
    });

    const result = await fetchRealMatchEnrichment(fixture(), null, { needXg: true, needOdds: false });

    expect(result.xg?.data).toEqual({ homeXG: 1.6, awayXG: 0.7 });
    expect(result.xg?.homeSamples).toBe(5);
    expect(result.xg?.awaySamples).toBe(5);
    const used = result.xg?.sourceAttempts?.find((attempt) => attempt.status === "used");
    expect(used?.detail).toContain("Arsenal xG-for n=5 used");
    expect(used?.detail).toContain("Chelsea xG-against n=2 below minimum 3");
    expect(used?.detail).toContain("Chelsea xG-for n=2 below minimum 3");
    expect(used?.detail).toContain("Arsenal xG-against n=5 used");
  });

  it("logs each current-data provider as skipped in point-in-time mode", async () => {
    vi.stubEnv("ODDS_API_KEY", "test-key");
    vi.stubEnv("API_FOOTBALL_KEY", "test-key");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "test-key");
    providers.isBzzoiroConfigured.mockReturnValue(true);

    const result = await fetchRealMatchEnrichment(
      fixture(),
      { homeML: 110, drawML: 220, awayML: 240, provider: "Current feed" },
      {
        needXg: true,
        needOdds: true,
        includeMarketPrices: true,
        pointInTime: true,
      },
    );

    expect(result.odds).toBeNull();
    expect(result.xg).toBeNull();
    expect(result.marketPrices).toEqual([]);
    expect(result.attempts).toEqual([
      expect.objectContaining({ field: "xg", source: "Bzzoiro", status: "skipped" }),
      expect.objectContaining({ field: "odds", source: "The Odds API", status: "skipped" }),
      expect.objectContaining({ field: "odds", source: "API-Football", status: "skipped" }),
      expect.objectContaining({ field: "odds", source: "Bzzoiro", status: "skipped" }),
    ]);
    expect(providers.fetchLeagueRealOdds).not.toHaveBeenCalled();
    expect(providers.fetchApiFootballOddsWithPricesForMatch).not.toHaveBeenCalled();
    expect(providers.resolveBzzoiroEvent).not.toHaveBeenCalled();
  });

  it("returns explicit per-source skip reasons when all optional credentials are absent", async () => {
    vi.stubEnv("ODDS_API_KEY", "");
    vi.stubEnv("API_FOOTBALL_KEY", "");
    vi.stubEnv("FOOTBALL_API_KEY", "");
    vi.stubEnv("BZOOIRO_KEY", "");
    providers.isBzzoiroConfigured.mockReturnValue(false);

    const result = await fetchRealMatchEnrichment(fixture(), null, { needXg: true, needOdds: true });

    expect(result.xg?.data).toEqual({ homeXG: null, awayXG: null });
    expect(result.xg?.sourceAttempts).toEqual([
      { source: "Bzzoiro", status: "skipped", detail: "BZOOIRO_KEY is not configured" },
    ]);
    expect(result.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "The Odds API", status: "skipped" }),
      expect.objectContaining({ source: "API-Football", status: "skipped" }),
      expect.objectContaining({ source: "Bzzoiro", status: "skipped" }),
    ]));
    expect(providers.fetchLeagueRealOdds).not.toHaveBeenCalled();
    expect(providers.fetchApiFootballOddsWithPricesForMatch).not.toHaveBeenCalled();
    expect(providers.resolveBzzoiroEvent).not.toHaveBeenCalled();
  });
});
