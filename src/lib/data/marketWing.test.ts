import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "../espn";
import {
  americanOddsToDecimal,
  calculateBettingSplit,
  calculateOddsMovement,
  fetchMarketWingOdds,
} from "./marketWing";

const NOW = Date.parse("2026-12-05T12:00:00Z");

beforeEach(() => {
  for (const name of [
    "ODDSMAGNET_API_URL",
    "ODDSMAGNET_API_KEY",
    "ODDSMAGNET_AUTH_HEADER",
    "MOVIODDS_API_URL",
    "MOVIODDS_API_KEY",
    "MOVIODDS_AUTH_HEADER",
  ]) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function fixture(): FixtureLite {
  const team = (homeAway: "home" | "away", name: string) => ({
    id: `${homeAway}-id`,
    name,
    shortName: name,
    abbrev: homeAway === "home" ? "ARS" : "CHE",
    logo: null,
    color: null,
    score: null,
    homeAway,
  });
  return {
    id: "phase6-market-wing",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2099-12-12T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Arsenal"),
    away: team("away", "Chelsea"),
    neutralSite: false,
  };
}

function providerPayload(homeCurrent: number, moneyPct: number) {
  return {
    as_of: "2026-12-05T11:30:00Z",
    markets: [{
      market: "moneyline",
      odds_format: "decimal",
      outcomes: [{
        selection: "Home",
        opening_odds: 2.2,
        current_odds: homeCurrent,
        movement_window_hours: 6,
        opening_at: "2026-12-05T06:00:00Z",
        updated_at: "2026-12-05T11:30:00Z",
        betting_splits: { tickets_pct: 60, money_pct: moneyPct },
      }],
    }],
  };
}

describe("Market Wing odds normalization and calculations", () => {
  it("converts American prices and calculates the signed decimal-odds drop", () => {
    expect(americanOddsToDecimal(-110)).toBeCloseTo(1.90909, 4);
    const movement = calculateOddsMovement(-110, -130, "american");
    expect(movement).not.toBeNull();
    expect(movement?.direction).toBe("shortening");
    expect(movement?.oddsDropPct).toBeGreaterThan(7);
    expect(movement?.impliedProbabilityDeltaPct).toBeGreaterThan(4);

    const drift = calculateOddsMovement(2.0, 2.2, "decimal");
    expect(drift?.direction).toBe("drifting");
    expect(drift?.oddsDropPct).toBeCloseTo(-10, 8);
  });

  it("normalizes American provider prices when the feed omits an explicit format", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      as_of: "2026-12-05T11:30:00Z",
      markets: [{
        market: "moneyline",
        outcomes: [{
          selection: "Home",
          opening_odds: -110,
          current_odds: -130,
          movement_window_hours: 1,
          updated_at: "2026-12-05T11:30:00Z",
        }],
      }],
    }), { status: 200 }));

    const result = await fetchMarketWingOdds(fixture(), {
      now: () => NOW,
      oddsmagnet: { endpoint: "https://oddsmagnet.example/odds", apiKey: "mock-key" },
      moviodds: {},
      fetcher,
    });

    expect(result.quotes[0]).toMatchObject({
      oddsFormat: "american",
      openingDecimal: expect.closeTo(1.90909, 4),
      currentDecimal: expect.closeTo(1.76923, 4),
      direction: "shortening",
    });
  });

  it("calculates betting shares from reported percentages or observed counts and handle", () => {
    expect(calculateBettingSplit({ tickets_pct: 60, money_pct: 72 })).toEqual({
      ticketsPct: 60,
      moneyPct: 72,
      moneyTicketDeltaPct: 12,
    });
    expect(calculateBettingSplit({
      ticket_count: 65,
      total_tickets: 100,
      money_handle: 8100,
      total_handle: 10000,
    })).toEqual({
      ticketsPct: 65,
      moneyPct: 81,
      moneyTicketDeltaPct: 16,
    });
    expect(calculateBettingSplit({ ticket_count: 4, total_tickets: 0 })).toBeNull();
  });

  it("fetches both configured odds APIs, derives movement and preserves betting splits", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, _init) => {
      const url = new URL(String(input));
      const payload = url.hostname.startsWith("oddsmagnet")
        ? providerPayload(1.8, 74)
        : { data: providerPayload(1.9, 68) };
      return new Response(JSON.stringify(payload), { status: 200 });
    });

    const result = await fetchMarketWingOdds(fixture(), {
      now: () => NOW,
      oddsmagnet: {
        endpoint: "https://oddsmagnet.example/v1/odds",
        apiKey: "mock-oddsmagnet-key",
      },
      moviodds: {
        endpoint: "https://moviodds.example/v1/markets",
        apiKey: "mock-moviodds-key",
      },
      fetcher,
    });

    expect(fetcher).toHaveBeenCalledTimes(2);
    const firstCall = fetcher.mock.calls[0];
    const firstUrl = new URL(String(firstCall?.[0]));
    expect(firstUrl.searchParams.get("event_id")).toBe(fixture().id);
    expect(firstUrl.searchParams.get("home")).toBe("Arsenal");
    expect(firstCall?.[1]?.headers).toMatchObject({ Authorization: "Bearer mock-oddsmagnet-key" });
    expect(result.attempts.map(({ status }) => status)).toEqual(["used", "used"]);
    expect(result.quotes).toHaveLength(2);
    expect(result.quotes[0]).toMatchObject({
      source: "Oddsmagnet",
      marketLabel: "h2h",
      selection: "Home",
      openingDecimal: 2.2,
      currentDecimal: 1.8,
      oddsDropPct: expect.closeTo(18.1818, 3),
      direction: "shortening",
      bettingSplit: {
        ticketsPct: 60,
        moneyPct: 74,
        moneyTicketDeltaPct: 14,
      },
    });
    expect(result.bettingSplits).toHaveLength(2);
    if (process.env.ORACLE_PHASE6_SAMPLE_LOG === "1") {
      const sample = result.quotes.map((quote) => ({
        source: quote.source,
        market: `${quote.marketLabel}/${quote.selection}`,
        openingDecimal: quote.openingDecimal,
        currentDecimal: quote.currentDecimal,
        oddsDropPct: quote.oddsDropPct === null ? null : Number(quote.oddsDropPct.toFixed(2)),
        bettingSplit: quote.bettingSplit,
      }));
      console.info("[oracle][market-wing] mock-feed sample:", JSON.stringify(sample));
    }
  });

  it("does not call a provider without its endpoint/key and records a graceful 403", async () => {
    const fetcher = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    const skipped = await fetchMarketWingOdds(fixture(), {
      now: () => NOW,
      oddsmagnet: { endpoint: "https://oddsmagnet.example/v1/odds" },
      fetcher,
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(skipped.attempts[0]).toMatchObject({ source: "Oddsmagnet", status: "skipped" });

    const denied = await fetchMarketWingOdds(fixture(), {
      now: () => NOW,
      oddsmagnet: {
        endpoint: "https://oddsmagnet.example/v1/odds",
        apiKey: "mock-key",
      },
      fetcher,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(denied.quotes).toEqual([]);
    expect(denied.attempts[0]).toMatchObject({
      source: "Oddsmagnet",
      status: "error",
      detail: expect.stringContaining("HTTP 403"),
    });
  });
});
