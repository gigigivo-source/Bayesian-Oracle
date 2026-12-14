import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchOddsForEvent } from "./oddsFetcher";

function oddsRow(bookmaker: string, odds: number, slug = bookmaker.toLowerCase()) {
  return {
    event_id: 123,
    market: "1x2",
    outcome: "HOME",
    outcome_name: "Home",
    bookmaker_slug: slug,
    bookmaker_name: bookmaker,
    decimal_odds: odds,
    implied_probability: 1 / odds,
  };
}

beforeEach(() => {
  vi.stubEnv("BZOOIRO_KEY", "free-key");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Bzzoiro free odds source", () => {
  it("keeps only the consensus aggregate when a response includes named-book rows", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [
        oddsRow("Consensus", 2.1, "consensus"),
        oddsRow("Book A", 2.3, "book-a"),
      ],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const rows = await fetchOddsForEvent("123");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(rows).toEqual([{
      bookmaker: "Consensus",
      marketLabel: "1x2",
      line: null,
      selection: "Home",
      odds: 2.1,
      outcome: "HOME",
      impliedProbability: 1 / 2.1,
    }]);
  });

  it("preserves a direct consensus Double Chance decimal price", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [{
        event_id: 123,
        market: "double_chance",
        outcome: "1X",
        outcome_name: "Arsenal or Draw",
        bookmaker_slug: "consensus",
        bookmaker_name: "Consensus",
        decimal_odds: 1.42,
        implied_probability: 1 / 1.42,
      }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchOddsForEvent("123")).resolves.toEqual([{
      bookmaker: "Consensus",
      marketLabel: "double_chance",
      line: null,
      selection: "Arsenal or Draw",
      odds: 1.42,
      outcome: "1X",
      impliedProbability: 1 / 1.42,
    }]);
  });

  it("does not fall back to named bookmaker prices when no consensus row exists", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [oddsRow("Book A", 2.3, "book-a")],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchOddsForEvent("123")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
