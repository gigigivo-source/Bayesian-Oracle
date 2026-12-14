import { fetchScoreboardWithStatus, type FixtureLite } from "@/lib/espn";

export const dynamic = "force-dynamic";

const CACHE_TTL_MS = 5 * 60_000;
const FAILED_SCAN_RETRY_MS = 30_000;

type Availability = "available" | "degraded" | "unavailable";

interface FixtureCacheEntry {
  fixtures: FixtureLite[];
  at: number;
  availability: Availability;
  successfulRequests: number;
  failedRequests: number;
  stale: boolean;
}

let fixtureCache: FixtureCacheEntry | null = null;

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

function dedupeFixtures(fixtures: FixtureLite[]): FixtureLite[] {
  const seen = new Set<string>();
  return fixtures.filter((fixture) => {
    if (seen.has(fixture.id)) return false;
    seen.add(fixture.id);
    return true;
  });
}

function searchDayKeys(now = new Date()): string[] {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 7));
  const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 14));
  const days: string[] = [];
  for (let time = first.getTime(); time <= last.getTime(); time += 24 * 60 * 60_000) {
    days.push(fmt(new Date(time)));
  }
  return days;
}

async function getFixtureCache(): Promise<FixtureCacheEntry & { cached: boolean }> {
  if (fixtureCache) {
    const ttl = fixtureCache.availability === "unavailable" || fixtureCache.stale
      ? FAILED_SCAN_RETRY_MS
      : CACHE_TTL_MS;
    if (Date.now() - fixtureCache.at < ttl) return { ...fixtureCache, cached: true };
  }

  const previous = fixtureCache;
  // The global ESPN scoreboard covers all competitions in one request per day.
  // Searching a 22-day window through every league's date-range helper would
  // expand into hundreds of sequential calls; bounded day slices keep Search
  // responsive while still covering recent results and upcoming fixtures.
  const days = searchDayKeys();
  const sources = await Promise.all(
    days.map((day) => fetchScoreboardWithStatus("all", day)),
  );
  const successfulRequests = sources.filter((source) => source.available).length;
  const failedRequests = sources.length - successfulRequests;

  if (successfulRequests === 0) {
    // If a refresh fails completely, preserve the last known fixtures but mark
    // them stale/degraded. With no prior data, report unavailable instead of
    // silently converting an outage into a valid empty search result.
    fixtureCache = {
      fixtures: previous?.fixtures ?? [],
      at: Date.now(),
      availability: previous?.fixtures.length ? "degraded" : "unavailable",
      successfulRequests: 0,
      failedRequests: sources.length,
      stale: Boolean(previous?.fixtures.length),
    };
    return { ...fixtureCache, cached: false };
  }

  fixtureCache = {
    fixtures: dedupeFixtures(sources.flatMap((source) => source.fixtures)),
    at: Date.now(),
    availability: failedRequests === 0 ? "available" : "degraded",
    successfulRequests,
    failedRequests,
    stale: false,
  };
  return { ...fixtureCache, cached: false };
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const q = (searchParams.get("q") ?? "").toLowerCase().trim();

  if (q.length < 2) {
    return Response.json({
      results: [],
      availability: "available" satisfies Availability,
      cached: false,
      stale: false,
      total: 0,
    });
  }

  const snapshot = await getFixtureCache();
  const matches = snapshot.fixtures.filter((fixture) => {
    const text = `${fixture.home.name} ${fixture.away.name} ${fixture.home.shortName} ${fixture.away.shortName} ${fixture.leagueName}`.toLowerCase();
    return text.includes(q);
  });

  // Live → upcoming → finished; within each group sort by date ascending.
  matches.sort((a, b) => {
    const rank = (state: string) => (state === "in" ? 0 : state === "pre" ? 1 : 2);
    if (rank(a.state) !== rank(b.state)) return rank(a.state) - rank(b.state);
    return new Date(a.date).getTime() - new Date(b.date).getTime();
  });

  return Response.json({
    results: matches.slice(0, 20),
    availability: snapshot.availability,
    cached: snapshot.cached,
    stale: snapshot.stale,
    successfulRequests: snapshot.successfulRequests,
    failedRequests: snapshot.failedRequests,
    total: snapshot.fixtures.length,
  });
}
