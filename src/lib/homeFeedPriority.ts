/**
 * Home Top Feed presentation order. This is intentionally separate from the
 * shared league-priority table used by other views and API routes: it changes
 * only how the Home feed groups leagues in the browser.
 *
 * Slugs below are the canonical ESPN strings used in this repository (for
 * example, `uefa.champions`, not the shorthand `uefa.cl`). Lower tiers have
 * lower display priority; unlisted leagues fall back to Tier 4.
 */
export const LEAGUE_TIER_MAP: Readonly<Record<string, number>> = {
  // Tier 1 — Europe top five
  "eng.1": 1,
  "esp.1": 1,
  "ita.1": 1,
  "ger.1": 1,
  "fra.1": 1,

  // Tier 2 — UEFA club competitions and major second divisions
  "uefa.champions": 2,
  "uefa.europa": 2,
  "uefa.europa.conf": 2,
  "eng.2": 2,
  "esp.2": 2,
  "ita.2": 2,
  "ger.2": 2,
  "fra.2": 2,

  // Tier 3 — other prominent leagues
  "ned.1": 3,
  "por.1": 3,
  "bra.1": 3,
  "usa.1": 3,
};

export const DEFAULT_HOME_FEED_TIER = 4;

export interface HomeFeedPriorityBlock {
  slug?: string | null;
  label?: string | null;
  upcoming?: readonly { date?: string | null }[] | null;
}

export interface HomeFeedPriorityFixture {
  leagueSlug?: string | null;
  leagueName?: string | null;
  date?: string | null;
  id?: string | null;
}

/** Return the configured Home tier, defaulting unknown or missing slugs to 4. */
export function homeFeedTier(slug: string | null | undefined): number {
  const key = slug?.trim() ?? "";
  if (!Object.prototype.hasOwnProperty.call(LEAGUE_TIER_MAP, key)) {
    return DEFAULT_HOME_FEED_TIER;
  }
  return LEAGUE_TIER_MAP[key];
}

function earliestUpcomingKickoff(block: HomeFeedPriorityBlock): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const fixture of block.upcoming ?? []) {
    if (typeof fixture.date !== "string") continue;
    const kickoff = Date.parse(fixture.date);
    if (Number.isFinite(kickoff) && kickoff < earliest) earliest = kickoff;
  }
  return earliest;
}

/**
 * Order Home feed league blocks by configured tier, then earliest upcoming
 * kickoff within the tier. Blocks without a valid upcoming kickoff follow
 * dated blocks; slug/label provide a deterministic final tie-break.
 */
export function compareHomeFeedBlocks<T extends HomeFeedPriorityBlock>(a: T, b: T): number {
  const tierDifference = homeFeedTier(a.slug) - homeFeedTier(b.slug);
  if (tierDifference !== 0) return tierDifference;

  const aKickoff = earliestUpcomingKickoff(a);
  const bKickoff = earliestUpcomingKickoff(b);
  if (aKickoff < bKickoff) return -1;
  if (aKickoff > bKickoff) return 1;

  const aSlug = a.slug?.trim() ?? "";
  const bSlug = b.slug?.trim() ?? "";
  if (aSlug < bSlug) return -1;
  if (aSlug > bSlug) return 1;

  const aLabel = a.label ?? "";
  const bLabel = b.label ?? "";
  return aLabel < bLabel ? -1 : aLabel > bLabel ? 1 : 0;
}

/** Sort individual match cards with the same Home tier and kickoff rules. */
export function compareHomeFeedFixtures<T extends HomeFeedPriorityFixture>(a: T, b: T): number {
  const tierDifference = homeFeedTier(a.leagueSlug) - homeFeedTier(b.leagueSlug);
  if (tierDifference !== 0) return tierDifference;

  const aKickoff = typeof a.date === "string" ? Date.parse(a.date) : Number.POSITIVE_INFINITY;
  const bKickoff = typeof b.date === "string" ? Date.parse(b.date) : Number.POSITIVE_INFINITY;
  const safeAKickoff = Number.isFinite(aKickoff) ? aKickoff : Number.POSITIVE_INFINITY;
  const safeBKickoff = Number.isFinite(bKickoff) ? bKickoff : Number.POSITIVE_INFINITY;
  if (safeAKickoff < safeBKickoff) return -1;
  if (safeAKickoff > safeBKickoff) return 1;

  const aSlug = a.leagueSlug?.trim() ?? "";
  const bSlug = b.leagueSlug?.trim() ?? "";
  if (aSlug < bSlug) return -1;
  if (aSlug > bSlug) return 1;

  const aId = a.id ?? "";
  const bId = b.id ?? "";
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}
