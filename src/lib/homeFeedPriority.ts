/**
 * Home Top Feed presentation order. This is intentionally separate from the
 * shared league-priority table used by other views: the `/api/top` payload and
 * the client both use this comparator to keep displayed blocks consistent.
 *
 * Slugs below are the canonical ESPN strings used in this repository (for
 * example, `uefa.champions`, not the shorthand `uefa.cl`). Lower tiers have
 * lower display priority; unlisted leagues fall back to Tier 4.
 */
export const EUROPE_TOP_FIVE_ORDER = [
  "eng.1",
  "esp.1",
  "ger.1",
  "ita.1",
  "fra.1",
] as const;

const EUROPE_TOP_FIVE_RANK: ReadonlyMap<string, number> = new Map(
  EUROPE_TOP_FIVE_ORDER.map((slug, rank) => [slug, rank]),
);

export const LEAGUE_TIER_MAP: Readonly<Record<string, number>> = {
  // Tier 1 — Europe top five (ordered by competition rank above)
  "eng.1": 1,
  "esp.1": 1,
  "ger.1": 1,
  "ita.1": 1,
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
 * Order Home feed league blocks by configured tier. Europe’s Big Five have a
 * fixed ranking (EPL, LaLiga, Bundesliga, Serie A, Ligue 1); kickoff time must
 * not reshuffle that requested order. Other leagues use earliest kickoff,
 * followed by a deterministic slug/label tie-break.
 */
export function compareHomeFeedBlocks<T extends HomeFeedPriorityBlock>(a: T, b: T): number {
  const tierDifference = homeFeedTier(a.slug) - homeFeedTier(b.slug);
  if (tierDifference !== 0) return tierDifference;

  const aRank = EUROPE_TOP_FIVE_RANK.get(a.slug?.trim() ?? "");
  const bRank = EUROPE_TOP_FIVE_RANK.get(b.slug?.trim() ?? "");
  if (aRank !== undefined || bRank !== undefined) {
    if (aRank === undefined) return 1;
    if (bRank === undefined) return -1;
    return aRank - bRank;
  }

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

  const aSlug = a.leagueSlug?.trim() ?? "";
  const bSlug = b.leagueSlug?.trim() ?? "";
  const aRank = EUROPE_TOP_FIVE_RANK.get(aSlug);
  const bRank = EUROPE_TOP_FIVE_RANK.get(bSlug);
  if (aRank !== undefined || bRank !== undefined) {
    if (aRank === undefined) return 1;
    if (bRank === undefined) return -1;
    if (aRank !== bRank) return aRank - bRank;
  }

  const aKickoff = typeof a.date === "string" ? Date.parse(a.date) : Number.POSITIVE_INFINITY;
  const bKickoff = typeof b.date === "string" ? Date.parse(b.date) : Number.POSITIVE_INFINITY;
  const safeAKickoff = Number.isFinite(aKickoff) ? aKickoff : Number.POSITIVE_INFINITY;
  const safeBKickoff = Number.isFinite(bKickoff) ? bKickoff : Number.POSITIVE_INFINITY;
  if (safeAKickoff < safeBKickoff) return -1;
  if (safeAKickoff > safeBKickoff) return 1;

  if (aSlug < bSlug) return -1;
  if (aSlug > bSlug) return 1;

  const aId = a.id ?? "";
  const bId = b.id ?? "";
  return aId < bId ? -1 : aId > bId ? 1 : 0;
}
