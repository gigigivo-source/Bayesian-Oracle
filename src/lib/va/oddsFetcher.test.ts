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

  it("does not fall back to named bookmaker prices when no consensus row exists", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      results: [oddsRow("Book A", 2.3, "book-a")],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchOddsForEvent("123")).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
