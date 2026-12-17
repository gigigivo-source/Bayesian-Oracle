import { describe, expect, it } from "vitest";
import {
  compareHomeFeedBlocks,
  compareHomeFeedFixtures,
  DEFAULT_HOME_FEED_TIER,
  homeFeedTier,
  LEAGUE_TIER_MAP,
} from "./homeFeedPriority";

describe("Home Top Feed league tiers", () => {
  it("uses canonical ESPN slugs for the requested tiers", () => {
    for (const slug of ["eng.1", "esp.1", "ita.1", "ger.1", "fra.1"]) {
      expect(homeFeedTier(slug)).toBe(1);
    }

    for (const slug of [
      "uefa.champions",
      "uefa.europa",
      "uefa.europa.conf",
      "eng.2",
      "esp.2",
      "ita.2",
      "ger.2",
      "fra.2",
    ]) {
      expect(homeFeedTier(slug)).toBe(2);
    }

    for (const slug of ["ned.1", "por.1", "bra.1", "usa.1"]) {
      expect(homeFeedTier(slug)).toBe(3);
    }

    expect(LEAGUE_TIER_MAP["uefa.cl"]).toBeUndefined();
    expect(homeFeedTier("uefa.cl")).toBe(DEFAULT_HOME_FEED_TIER);
  });

  it("defaults unknown or inherited-property slugs to Tier 4", () => {
    expect(homeFeedTier("unknown.99")).toBe(4);
    expect(homeFeedTier("toString")).toBe(4);
    expect(homeFeedTier(undefined)).toBe(4);
  });

  it("pins Europe top five blocks in the requested league ranking", () => {
    const blocks = [
      { slug: "fra.1", label: "Ligue 1", upcoming: [{ date: "2026-12-05T09:00:00Z" }] },
      { slug: "ita.1", label: "Serie A", upcoming: [{ date: "2026-12-05T10:00:00Z" }] },
      { slug: "ger.1", label: "Bundesliga", upcoming: [{ date: "2026-12-05T11:00:00Z" }] },
      { slug: "esp.1", label: "LaLiga", upcoming: [{ date: "2026-12-05T12:00:00Z" }] },
      { slug: "eng.1", label: "Premier League", upcoming: [{ date: "2026-12-05T23:00:00Z" }] },
    ];

    expect([...blocks].sort(compareHomeFeedBlocks).map(({ slug }) => slug)).toEqual([
      "eng.1", "esp.1", "ger.1", "ita.1", "fra.1",
    ]);
  });

  it("orders other blocks by tier, then earliest upcoming kickoff", () => {
    const block = (slug: string, kickoff?: string) => ({
      slug,
      label: slug,
      upcoming: kickoff ? [{ date: kickoff }] : [],
    });
    const blocks = [
      block("unknown.99", "2026-12-05T01:00:00Z"),
      block("uefa.europa", "2026-12-05T22:00:00Z"),
      block("eng.1", "2026-12-05T20:00:00Z"),
      block("esp.1", "2026-12-05T18:00:00Z"),
      block("eng.2", "2026-12-05T10:00:00Z"),
      block("ned.1", "2026-12-05T12:00:00Z"),
      block("uefa.champions", "2026-12-05T09:00:00Z"),
      block("uefa.europa.conf", "2026-12-05T14:00:00Z"),
      block("bra.1", "2026-12-05T11:00:00Z"),
    ];

    expect([...blocks].sort(compareHomeFeedBlocks).map(({ slug }) => slug)).toEqual([
      "eng.1",
      "esp.1",
      "uefa.champions",
      "eng.2",
      "uefa.europa.conf",
      "uefa.europa",
      "bra.1",
      "ned.1",
      "unknown.99",
    ]);
  });

  it("pins Big Five fixtures in league order before kickoff sorting", () => {
    const fixtures = [
      { id: "ligue-1", leagueSlug: "fra.1", date: "2026-12-05T01:00:00Z" },
      { id: "serie-a", leagueSlug: "ita.1", date: "2026-12-05T02:00:00Z" },
      { id: "bundesliga", leagueSlug: "ger.1", date: "2026-12-05T03:00:00Z" },
      { id: "laliga", leagueSlug: "esp.1", date: "2026-12-05T04:00:00Z" },
      { id: "premier", leagueSlug: "eng.1", date: "2026-12-05T23:00:00Z" },
      { id: "championship", leagueSlug: "eng.2", date: "2026-12-05T00:00:00Z" },
    ];

    expect([...fixtures].sort(compareHomeFeedFixtures).map(({ id }) => id)).toEqual([
      "premier", "laliga", "bundesliga", "serie-a", "ligue-1", "championship",
    ]);
  });

  it("sorts More Leagues cards with the same tier and kickoff rules", () => {
    const fixtures = [
      { id: "unknown", leagueSlug: "unknown.99", date: "2026-12-05T01:00:00Z" },
      { id: "usa", leagueSlug: "usa.1", date: "2026-12-05T12:00:00Z" },
      { id: "championship", leagueSlug: "eng.2", date: "2026-12-05T22:00:00Z" },
      { id: "premier", leagueSlug: "eng.1", date: "2026-12-05T23:00:00Z" },
    ];

    expect([...fixtures].sort(compareHomeFeedFixtures).map(({ id }) => id)).toEqual([
      "premier",
      "championship",
      "usa",
      "unknown",
    ]);
  });

  it("puts blocks without a valid upcoming kickoff after dated blocks in the same tier", () => {
    const blocks = [
      { slug: "usa.1", upcoming: [{ date: "not-a-date" }] },
      { slug: "bra.1", upcoming: [{ date: "2026-12-05T13:00:00Z" }] },
      { slug: "ned.1", upcoming: [] },
    ];

    expect([...blocks].sort(compareHomeFeedBlocks).map(({ slug }) => slug)).toEqual([
      "bra.1",
      "ned.1",
      "usa.1",
    ]);
  });
});
