// ĞIGI GIVØ — settledBy provenance kernel tests (Phase 2).

import { describe, expect, it } from "vitest";
import { PROVENANCE, REGISTRY_STAT_TO_FIELD, settledByFor } from "./provenance";
import { MARKET_REGISTRY } from "@/lib/engine/registry";
import { emptyTeamStats, type CanonicalMatchStats, type StatsFieldSources } from "@/lib/data/types";

function statsWithSources(fieldSources: StatsFieldSources | null): CanonicalMatchStats {
  return {
    home: emptyTeamStats(),
    away: emptyTeamStats(),
    metadata: {
      sources: ["SportScore"],
      fetchedAt: new Date().toISOString(),
      fieldSources: fieldSources ?? undefined,
      ...(fieldSources ? { fieldSources } : {}),
    },
  } as CanonicalMatchStats;
}

const bothSides = (source: string): StatsFieldSources => ({
  home: { corners: source },
  away: { corners: source },
});

describe("settledByFor", () => {
  it("never stamps a pending pick", () => {
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "pending",
        stats: null,
      }),
    ).toBeNull();
  });

  it("labels data-unavailability voids as void:no-data", () => {
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "void",
        reason: "no-data",
        stats: null,
      }),
    ).toBe(PROVENANCE.voidNoData);
  });

  it("labels push voids by the deciding source, not as no-data", () => {
    const label = settledByFor({
      requiredStats: ["corners"],
      outcome: "void",
      stats: statsWithSources(bothSides("API-Football")),
      fieldSources: bothSides("API-Football"),
      fallbackSource: "espn-summary",
    });
    expect(label).toBe("API-Football");
  });

  it("attributes score-derived legs to the result feed", () => {
    expect(
      settledByFor({
        requiredStats: [],
        outcome: "won",
        stats: null,
        resultSource: "espn-summary",
      }),
    ).toBe("espn-summary");
    expect(
      settledByFor({ requiredStats: [], outcome: "won", stats: null }),
    ).toBe(PROVENANCE.score);
  });

  it("names a single provider when both sides agree", () => {
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "won",
        stats: statsWithSources(bothSides("SportScore")),
        fieldSources: bothSides("SportScore"),
      }),
    ).toBe("SportScore");
  });

  it("says multi-source when home and away disagree", () => {
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "lost",
        stats: statsWithSources({
          home: { corners: "SportScore" },
          away: { corners: "API-Football" },
        }),
        fieldSources: {
          home: { corners: "SportScore" },
          away: { corners: "API-Football" },
        },
      }),
    ).toBe(PROVENANCE.multi);
  });

  it("falls back to the boxscore source, then unknown, without provenance", () => {
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "won",
        stats: statsWithSources(null),
        fieldSources: null,
        fallbackSource: "espn-summary",
      }),
    ).toBe("espn-summary");
    const bareStats = statsWithSources(null);
    (bareStats.metadata as { sources?: string[] }).sources = [];
    expect(
      settledByFor({
        requiredStats: ["corners"],
        outcome: "won",
        stats: bareStats,
        fieldSources: null,
        fallbackSource: null,
      }),
    ).toBe(PROVENANCE.unknown);
  });

  it("attributes feed-derived goal markets to the timeline", () => {
    expect(
      settledByFor({
        requiredStats: ["goalEvents"],
        outcome: "won",
        stats: null,
        goalsFromFeed: true,
      }),
    ).toBe(PROVENANCE.timeline);
    expect(
      settledByFor({
        requiredStats: ["halfGoals"],
        outcome: "won",
        stats: null,
        halftimeFromFeed: true,
      }),
    ).toBe(PROVENANCE.timeline);
  });

  it("maps every non-exempt registry input to a canonical field", () => {
    const exempt = new Set(["goalEvents", "halfGoals"]);
    for (const definition of MARKET_REGISTRY) {
      for (const input of definition.requiredStats) {
        if (exempt.has(input)) continue;
        expect(REGISTRY_STAT_TO_FIELD[input], `${definition.id}:${input}`).toBeDefined();
      }
    }
  });
});
