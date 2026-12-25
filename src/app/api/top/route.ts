import {
  fetchAllScoreboard,
  fetchOpenfootballFixturesInRange,
  type FixtureLite,
} from "@/lib/espn";
import { LEAGUE_MAP } from "@/lib/leagues";
import { attachFixtureCrests } from "@/lib/crests";
import {
  compareHomeFeedBlocks,
  compareHomeFeedFixtures,
} from "@/lib/homeFeedPriority";
import { canonicalLeagueSlug } from "@/lib/leaguePriority";
import { observeFinalFixtures } from "@/lib/settlement/proactive";

export const dynamic = "force-dynamic";

// Featured leagues on the Top Matches home feed.
// ESPN supplies the live ±1-day window; when it has no upcoming fixtures, the
// OpenFootball fallback can show real scheduled matches up to seven days ahead.
const FEATURED = [
  // Keep the default payload order aligned with the visible Home feed order;
  // explicit client/server sorting below also covers user-provided payloads.
  { slug: "eng.1",                 label: "Premier League" },
  { slug: "esp.1",                 label: "LaLiga" },
  { slug: "ger.1",                 label: "Bundesliga" },
  { slug: "ita.1",                 label: "Serie A" },
  { slug: "fra.1",                 label: "Ligue 1" },
  { slug: "bra.1",                 label: "Brasileirão" },
  { slug: "arg.1",                 label: "Liga Profesional" },
  { slug: "mex.1",                 label: "Liga MX" },
  { slug: "usa.1",                 label: "MLS" },
  { slug: "ksa.1",                 label: "Saudi Pro League" },
  { slug: "jpn.1",                 label: "J1 League" },
  { slug: "conmebol.libertadores", label: "Copa Libertadores" },
  { slug: "conmebol.sudamericana", label: "Copa Sudamericana" },
  { slug: "ned.1",                 label: "Eredivisie" },
  { slug: "por.1",                 label: "Primeira Liga" },
  { slug: "uefa.champions",        label: "Champions League" },
  { slug: "uefa.europa",           label: "Europa League" },
  { slug: "conmebol.america",      label: "Copa América" },
  { slug: "fifa.world",            label: "FIFA World Cup" },
  { slug: "uefa.euro",             label: "UEFA Euro" },
];

// Keep the existing restricted-egress fallback policy: the five major
// European leagues are the supported OpenFootball fixture feeds.
const OPENFOOTBALL_FALLBACK_SLUGS = new Set([
  "eng.1",
  "esp.1",
  "ger.1",
  "ita.1",
  "fra.1",
]);

const EXTRA = [
  { slug: "sco.1",   label: "Scottish Premiership" },
  { slug: "bel.1",   label: "Belgian Pro League" },
  { slug: "tur.1",   label: "Süper Lig" },
  { slug: "kor.1",   label: "K League 1" },
  { slug: "chn.1",   label: "Chinese Super League" },
  { slug: "aus.1",   label: "A-League" },
  { slug: "col.1",   label: "Primera A Colombia" },
  { slug: "chi.1",   label: "Primera División Chile" },
  { slug: "uru.1",   label: "Primera División Uruguay" },
  { slug: "per.1",   label: "Liga 1 Perú" },
  { slug: "ecu.1",   label: "LigaPro Ecuador" },
  { slug: "par.1",   label: "Primera División Paraguay" },
  { slug: "ven.1",   label: "Liga FUTVE" },
  { slug: "can.1",   label: "Canadian Premier League" },
  { slug: "ind.1",   label: "Indian Super League" },
  { slug: "tha.1",   label: "Thai League 1" },
  { slug: "mys.1",   label: "Malaysia Super League" },
  { slug: "idn.1",   label: "Liga 1 Indonesia" },
  { slug: "uae.1",   label: "UAE Pro League" },
  { slug: "qat.1",   label: "Qatar Stars League" },
  { slug: "egy.1",   label: "Egyptian Premier League" },
  { slug: "rsa.1",   label: "South African Premiership" },
  { slug: "nga.1",   label: "Nigeria Premier League" },
  { slug: "mar.1",   label: "Botola Pro (Morocco)" },
  { slug: "nor.1",   label: "Eliteserien" },
  { slug: "swe.1",   label: "Allsvenskan" },
  { slug: "den.1",   label: "Danish Superliga" },
  { slug: "eng.2",   label: "Championship" },
  { slug: "ger.2",   label: "2. Bundesliga" },
  { slug: "esp.2",   label: "LaLiga 2" },
  { slug: "ita.2",   label: "Serie B" },
  { slug: "fra.2",   label: "Ligue 2" },
  { slug: "pol.1",   label: "Ekstraklasa" },
  { slug: "cze.1",   label: "Czech First League" },
  { slug: "gre.1",   label: "Super League Greece" },
  { slug: "srb.1",   label: "SuperLiga Serbia" },
  { slug: "cro.1",   label: "HNL Croatia" },
  { slug: "ukr.1",   label: "Ukrainian Premier League" },
  { slug: "isr.1",   label: "Israeli Premier League" },
  { slug: "caf.champions",         label: "CAF Champions League" },
  { slug: "afc.champions",         label: "AFC Champions League" },
  { slug: "concacaf.champions",    label: "CONCACAF Champions Cup" },
  { slug: "fifa.cwc",              label: "FIFA Club World Cup" },
  { slug: "uefa.nations",          label: "UEFA Nations League" },
  { slug: "concacaf.gold",         label: "CONCACAF Gold Cup" },
  { slug: "caf.nations",           label: "Africa Cup of Nations" },
  { slug: "afc.asian.cup",         label: "AFC Asian Cup" },
  { slug: "fifa.friendly",         label: "International Friendlies" },
];

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

/** UTC day key ("YYYYMMDD") for a fixture's ISO kickoff time. */
function dayKey(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : fmt(new Date(t));
}

interface LeagueBlock {
  slug:     string;
  label:    string;
  fixtures: FixtureLite[];
  upcoming: FixtureLite[];
  results:  FixtureLite[];
}

interface TopFeedDiagnostics {
  provider: "ESPN";
  status: "available" | "partial" | "unavailable";
  requestedDays: number;
  successfulDays: number;
  unavailableDays: string[];
  fixturesReceived: number;
  fixturesMapped: number;
  fallbackLeagues: string[];
}

interface TopPayload {
  featured:  LeagueBlock[];
  extra:     LeagueBlock[];
  live:      FixtureLite[];
  liveCount: number;
  sourceDiagnostics: TopFeedDiagnostics;
}

const TOP_LEAGUES = new Map(
  [...FEATURED, ...EXTRA].map((league) => [canonicalLeagueSlug(league.slug), league]),
);
const TOP_LEAGUE_NAMES = [...TOP_LEAGUES.entries()].map(([slug, league]) => ({
  slug,
  names: [league.label, LEAGUE_MAP[slug]?.name ?? ""].filter(Boolean),
}));

function normalizeLeagueName(name: string): string {
  return name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function leagueNameMatchScore(target: string, candidate: string): number {
  if (!target || !candidate) return 0;
  if (target === candidate) return 10_000 + candidate.length;
  if (target.includes(candidate) || candidate.includes(target)) {
    return 1_000 + Math.min(target.length, candidate.length);
  }
  const words = target.split(" ").filter((word) => word.length > 2);
  const candidateWords = new Set(candidate.split(" ").filter((word) => word.length > 2));
  const overlap = words.filter((word) => candidateWords.has(word)).length;
  return words.length > 0 && overlap >= 2 && overlap / words.length >= 0.6
    ? 100 + overlap * 10
    : 0;
}

/** Map ESPN's global scoreboard event to one of the home feed's known leagues. */
function resolveTopLeagueSlug(fixture: FixtureLite): string | null {
  const seasonSlug = fixture.competitionSlug
    ? canonicalLeagueSlug(fixture.competitionSlug)
    : "";
  if (seasonSlug && TOP_LEAGUES.has(seasonSlug)) return seasonSlug;

  const target = normalizeLeagueName(fixture.leagueName);
  let bestSlug: string | null = null;
  let bestScore = 0;
  let tied = false;
  for (const candidate of TOP_LEAGUE_NAMES) {
    const score = Math.max(...candidate.names.map((name) =>
      leagueNameMatchScore(target, normalizeLeagueName(name)),
    ));
    if (score > bestScore) {
      bestSlug = candidate.slug;
      bestScore = score;
      tied = false;
    } else if (score > 0 && score === bestScore && candidate.slug !== bestSlug) {
      tied = true;
    }
  }
  return tied ? null : bestSlug;
}

function utcDaysBetween(from: Date, to: Date): Date[] {
  const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  const end = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  const days: Date[] = [];
  while (cursor.getTime() <= end) {
    days.push(new Date(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

// ─── Snapshot cache ───────────────────────────────────────────────────────────
// The home feed fetches one global ESPN scoreboard per UTC day instead of
// fanning out across every league. Keep one shared snapshot per server instance:
//   • fresh  (< FRESH_MS)  → served immediately
//   • stale  (< MAX_AGE)   → served immediately, refreshed in the background
//   • absent               → built once; concurrent callers await the same build
const FRESH_MS   = Number(process.env.TOP_FEED_FRESH_MS ?? 30_000);
const MAX_AGE_MS = Number(process.env.TOP_FEED_MAX_AGE_MS ?? 5 * 60_000);

interface Snapshot { at: number; payload: TopPayload }

const globalForTop = globalThis as typeof globalThis & {
  __gigiTopSnapshot?: Snapshot | null;
  __gigiTopInFlight?: Promise<TopPayload> | null;
};

function getSnapshot(): Promise<TopPayload> {
  const snap = globalForTop.__gigiTopSnapshot ?? null;
  const age  = snap ? Date.now() - snap.at : Infinity;

  if (snap && age < FRESH_MS) return Promise.resolve(snap.payload);

  // Single-flight: only one rebuild runs at a time, however many requests land.
  if (!globalForTop.__gigiTopInFlight) {
    globalForTop.__gigiTopInFlight = buildTopFeed()
      .then((payload) => {
        // Do not pin an all-provider outage as a 5-minute empty snapshot. If an
        // older good snapshot exists, stale-while-revalidate keeps serving it.
        const hasFallback = payload.sourceDiagnostics.fallbackLeagues.length > 0;
        if (payload.sourceDiagnostics.status !== "unavailable" || hasFallback) {
          globalForTop.__gigiTopSnapshot = { at: Date.now(), payload };
        }
        return payload;
      })
      .catch((err) => {
        // Keep serving the last good snapshot if a rebuild fails.
        if (snap) return snap.payload;
        throw err;
      })
      .finally(() => { globalForTop.__gigiTopInFlight = null; });
  }

  // Stale-while-revalidate: return the old payload now, let the rebuild finish.
  if (snap && age < MAX_AGE_MS) {
    void globalForTop.__gigiTopInFlight;
    return Promise.resolve(snap.payload);
  }

  return globalForTop.__gigiTopInFlight;
}

// ─── Feed builder ─────────────────────────────────────────────────────────────

async function buildTopFeed(): Promise<TopPayload> {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setUTCDate(now.getUTCDate() - 1);
  const tomorrow = new Date(now);
  tomorrow.setUTCDate(now.getUTCDate() + 1);
  const nextWeek = new Date(now);
  nextWeek.setUTCDate(now.getUTCDate() + 7);
  nextWeek.setUTCHours(23, 59, 59, 999);
  const from7 = new Date(now);
  from7.setUTCDate(now.getUTCDate() - 7);

  const yKey = fmt(yesterday);
  const tKey = fmt(tomorrow);
  const nKey = fmt(now);
  const rKey = fmt(from7);
  const inWindow = (fixture: FixtureLite, from: string, to: string) => {
    const key = dayKey(fixture.date);
    return key !== "" && key >= from && key <= to;
  };

  // The old home feed called fetchScoreboard once for each of ~70 leagues.
  // A range is expanded by that helper into one request per day, so a cold
  // build could fan out hundreds of requests and silently turn ESPN failures
  // into empty league blocks. The global soccer scoreboard already contains
  // all competitions: request each of the nine UTC dates once, then group by
  // the event's season slug (with a conservative name fallback).
  const scoreboardDays = utcDaysBetween(from7, tomorrow).map(fmt);
  const dayBoards = await Promise.all(scoreboardDays.map(async (day) => ({
    day,
    fixtures: await fetchAllScoreboard(day).catch(() => null),
  })));
  observeFinalFixtures(dayBoards.flatMap((result) => result.fixtures ?? []));
  const unavailableDays = dayBoards
    .filter((result) => result.fixtures === null)
    .map((result) => result.day);
  const successfulDays = dayBoards.length - unavailableDays.length;
  const fixturesByLeague = new Map<string, FixtureLite[]>();
  const seen = new Set<string>();
  let fixturesReceived = 0;
  let fixturesMapped = 0;

  for (const result of dayBoards) {
    for (const fixture of result.fixtures ?? []) {
      fixturesReceived++;
      const slug = resolveTopLeagueSlug(fixture);
      if (!slug) continue;
      const eventKey = `${slug}:${fixture.id}`;
      if (seen.has(eventKey)) continue;
      seen.add(eventKey);
      fixturesMapped++;
      const league = TOP_LEAGUES.get(slug);
      const mapped: FixtureLite = {
        ...fixture,
        leagueSlug: slug,
        leagueName: LEAGUE_MAP[slug]?.name ?? league?.label ?? fixture.leagueName,
      };
      const rows = fixturesByLeague.get(slug) ?? [];
      rows.push(mapped);
      fixturesByLeague.set(slug, rows);
    }
  }

  const fallbackLeagues = new Set<string>();
  const featured = await Promise.all(FEATURED.map(async (league): Promise<LeagueBlock> => {
    const all = fixturesByLeague.get(league.slug) ?? [];
    const todayFixtures = all.filter((fixture) => inWindow(fixture, yKey, tKey));
    const recentFixtures = all.filter((fixture) => inWindow(fixture, rKey, nKey));
    const isUpcoming = (fixture: FixtureLite) => {
      if (fixture.state === "in") return true;
      const kickoff = Date.parse(fixture.date);
      return fixture.state === "pre" && Number.isFinite(kickoff) && kickoff >= now.getTime();
    };
    const espnUpcoming = todayFixtures
      .filter(isUpcoming)
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));

    let fallbackUpcoming: FixtureLite[] = [];
    if (espnUpcoming.length === 0 && OPENFOOTBALL_FALLBACK_SLUGS.has(league.slug)) {
      const schedule = await fetchOpenfootballFixturesInRange(league.slug, now, nextWeek).catch((error) => {
        console.warn(`[TopFeed] OpenFootball fallback failed for ${league.slug}: ${String(error)}`);
        return [] as FixtureLite[];
      });
      fallbackUpcoming = schedule.filter((fixture) =>
        (fixture.state === "pre" || fixture.state === "in") && isUpcoming(fixture),
      );
      if (fallbackUpcoming.length > 0) fallbackLeagues.add(league.slug);
      console.info(
        `[TopFeed] ${league.slug}: ESPN upcoming=${espnUpcoming.length}; ` +
        `OpenFootball upcoming=${fallbackUpcoming.length} through ${fmt(nextWeek)}`,
      );
    }

    const upcoming = [...espnUpcoming, ...fallbackUpcoming]
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const results = recentFixtures
      .filter((fixture) => fixture.state === "post")
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
      .slice(0, 8);
    const seenFixtureIds = new Set<string>();
    const fixtures = [...todayFixtures, ...recentFixtures, ...fallbackUpcoming]
      .filter((fixture) => {
        if (seenFixtureIds.has(fixture.id)) return false;
        seenFixtureIds.add(fixture.id);
        return true;
      });

    return { slug: league.slug, label: league.label, fixtures, upcoming, results };
  }));

  const extra = EXTRA.map((league): LeagueBlock => {
    const fixtures = (fixturesByLeague.get(league.slug) ?? [])
      .filter((fixture) => inWindow(fixture, yKey, tKey));
    return {
      slug: league.slug,
      label: league.label,
      fixtures,
      upcoming: fixtures.filter((fixture) => fixture.state === "pre" || fixture.state === "in"),
      results: fixtures
        .filter((fixture) => fixture.state === "post")
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
        .slice(0, 5),
    };
  });

  // Feed cards may appear in the block's fixtures, upcoming, or results array.
  // Resolve the union once, including OpenFootball rows with no source logos,
  // then reuse those exact enriched objects in every response view.
  const visibleFixtures = new Map<string, FixtureLite>();
  for (const league of [...featured, ...extra]) {
    for (const fixture of [...league.fixtures, ...league.upcoming, ...league.results]) {
      visibleFixtures.set(`${fixture.leagueSlug}:${fixture.id}`, fixture);
    }
  }
  const crestFixtures = await attachFixtureCrests([...visibleFixtures.values()]);
  const crestByFixture = new Map(
    crestFixtures.map((fixture) => [`${fixture.leagueSlug}:${fixture.id}`, fixture]),
  );
  const withCrest = (fixture: FixtureLite) =>
    crestByFixture.get(`${fixture.leagueSlug}:${fixture.id}`) ?? fixture;
  const withCrestBlock = (league: LeagueBlock): LeagueBlock => ({
    ...league,
    fixtures: league.fixtures.map(withCrest),
    upcoming: league.upcoming.map(withCrest),
    results: league.results.map(withCrest),
  });
  const featuredWithCrests = featured.map(withCrestBlock);
  const extraWithCrests = extra.map(withCrestBlock);

  const uniqueLive = new Set<string>();
  const live = [...featuredWithCrests, ...extraWithCrests]
    .flatMap((league) => league.fixtures)
    .filter((fixture) => {
      if (fixture.state !== "in" || uniqueLive.has(fixture.id)) return false;
      uniqueLive.add(fixture.id);
      return true;
    })
    .sort(compareHomeFeedFixtures);

  const byLeaguePriority = compareHomeFeedBlocks;
  const status: TopFeedDiagnostics["status"] = successfulDays === 0
    ? "unavailable"
    : successfulDays < dayBoards.length ? "partial" : "available";

  return {
    featured: [...featuredWithCrests].sort(byLeaguePriority),
    extra: [...extraWithCrests].sort(byLeaguePriority),
    live,
    liveCount: live.length,
    sourceDiagnostics: {
      provider: "ESPN",
      status,
      requestedDays: dayBoards.length,
      successfulDays,
      unavailableDays,
      fixturesReceived,
      fixturesMapped,
      fallbackLeagues: [...fallbackLeagues].sort(),
    },
  };
}

export async function GET() {
  const payload = await getSnapshot();
  const cacheControl = payload.sourceDiagnostics.status === "unavailable"
    ? "no-store"
    : payload.sourceDiagnostics.status === "partial"
      ? "public, max-age=0, s-maxage=5, stale-while-revalidate=5"
      : "public, max-age=0, s-maxage=30, stale-while-revalidate=300";
  return Response.json(payload, {
    headers: {
      // Let a CDN absorb healthy polling, but do not pin provider outages or
      // serve long-lived stale data when the daily scoreboard scan is partial.
      "Cache-Control": cacheControl,
    },
  });
}
