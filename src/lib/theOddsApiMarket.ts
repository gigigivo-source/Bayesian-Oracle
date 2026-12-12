import { pricesForFixture } from "@/lib/market-odds";
import { fetchLeagueRealOdds } from "@/lib/va/realOddsFetcher";
import type { MarketBookPrice } from "@/lib/market-odds";

/**
 * Read The Odds API's free-tier football markets for one league and retain only
 * complete 1X2 lines whose home/away names match the requested fixture. The
 * fetcher provides quota-aware persistent caching; this bridge adds no other
 * bookmaker/data-source fallback.
 */
export async function fetchTheOddsApiBookPrices(
  leagueSlug: string,
  home: string,
  away: string,
  kickoffAt?: string | null,
): Promise<MarketBookPrice[]> {
  if (!leagueSlug.trim() || !home.trim() || !away.trim()) return [];

  let kickoff: Date | null = null;
  if (kickoffAt) {
    const parsed = new Date(kickoffAt);
    if (!Number.isFinite(parsed.getTime())) return [];
    kickoff = parsed;
  }

  try {
    const rows = await fetchLeagueRealOdds(leagueSlug, kickoff, false);
    return pricesForFixture(rows, home, away);
  } catch {
    return [];
  }
}
