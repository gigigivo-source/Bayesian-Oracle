import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/performance/first5" }));

vi.mock("@/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({
      limit: async () => [{
        id: 1, eventId: "event-1", matchLabel: "Home vs Away", homeTeam: "Home",
        awayTeam: "Away", league: "Premier League", leagueSlug: "eng.1",
        competitionName: "Premier League", matchDate: "2026-12-01", homeScore: 1,
        awayScore: 0, totalPicks: 1, hits: 1, misses: 0, pending: 0, accuracy: 1,
        top10Detail: [{ odds: 50 }], lowConfidence: false, rankingMode: "F",
        feature: "first5", market: "Goal in First 5 Minutes", selection: "No",
        outcome: "WIN", hitRate: 0.95, confidence: "HIGH", settledAt: new Date(),
        createdAt: new Date(),
      }],
    }) }) }) }),
  },
}));

const { default: Page } = await import("./page");

describe("First 5 performance integrity", () => {
  it("does not calculate or export profit from unverified historical odds", async () => {
    const element = await Page({ searchParams: Promise.resolve({ days: "all" }) });
    const html = renderToStaticMarkup(element);
    expect(html).toContain("P&amp;L and ROI are unavailable");
    expect(html).toContain("Historical outcomes may require review");
    expect(html).toContain("Home vs Away");
    expect(html).not.toContain("$490");
    expect(html).not.toContain("Profit/Loss");
    expect(html).not.toContain("pick-time 1xBet price");
    const href = html.match(/href="(data:text\/csv[^\"]+)"/);
    expect(href).not.toBeNull();
    const csv = decodeURIComponent(href![1].split(",")[1]);
    expect(csv).not.toContain("Profit/Loss");
    expect(csv).not.toContain("Odds");
  });
});
