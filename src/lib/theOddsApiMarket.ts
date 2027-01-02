import { pricesForFixture } from "@/lib/market-odds";
import { fetchLeagueRealOdds } from "@/lib/va/realOddsFetcher";
import { isDiagnosticReadOnly } from "@/lib/diagnosticReadOnly";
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
  if (!leagueSlug.trim() || !home.trim() || !away.trim() || !kickoffAt) return [];

  const kickoff = new Date(kickoffAt);
  if (!Number.isFinite(kickoff.getTime())) return [];

  try {
    const rows = isDiagnosticReadOnly()
      ? await fetchLeagueRealOdds(
          leagueSlug,
          kickoff,
          false,
          { usePersistentCache: false, bypassSingleFlight: true },
        )
      : await fetchLeagueRealOdds(leagueSlug, kickoff, false);
    return pricesForFixture(rows, home, away, kickoff);
  } catch {
    return [];
  }
}
