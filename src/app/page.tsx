"use client";

import Image from "next/image";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FixtureLite } from "@/lib/espn";
import type { LeagueDef } from "@/lib/leagues";
import { actualResultLabel, parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import {
  compareFixturesByPriority,
  compareLeaguePriority,
} from "@/lib/leaguePriority";
import {
  compareHomeFeedBlocks,
  compareHomeFeedFixtures,
  EUROPE_TOP_FIVE_ORDER,
} from "@/lib/homeFeedPriority";

import { FixtureCard, formatUtcDate, useUtcClock, utcDateKey } from "./_components/ui";
import { ErrorBoundary } from "./_components/ErrorBoundary";
import { AuthRequiredNotice } from "./_components/AuthRequiredNotice";
import { InstallBanner } from "./_components/InstallBanner";

// The match modal is ~1,300 lines of markup + the whole engine type surface and
// is only ever rendered after the user taps a fixture. Loading it lazily keeps
// it out of the initial page bundle so first paint isn't waiting on it.
const MatchDetail = dynamic(
  () => import("./_components/MatchDetail").then((m) => m.MatchDetail),
  {
    ssr: false,
    loading: () => (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm">
        <div className="font-mono text-sm text-amber-300 animate-pulse">Loading match…</div>
      </div>
    ),
  },
);

import {
  ACTION_AMBER,
  ACTION_BLUE,
  ACTION_EMERALD,
  ACTION_ROSE,
  CARD_SURFACE,
  CHIP,
  CHIP_OFF,
  CHIP_ON_AMBER,
  CHIP_ON_CYAN,
  CHIP_ON_EMERALD,
  CHIP_ON_VIOLET,
  MENU_ITEM,
  MENU_ITEM_ON,
  NAV_PILL,
  NAV_PILL_OFF,
  NAV_PILL_ON_AMBER,
  OUTLINE_AMBER,
  OUTLINE_NEUTRAL,
  OUTLINE_ROSE,
  NAV_PILL_PREMIUM,
  NAV_PILL_PREMIUM_OFF,
  NAV_PILL_PREMIUM_ON,
  GLASS_PANEL,
  GLASS_PILL_CONTAINER,
  GLASS_DROPDOWN,
  GOLD_GLOW_LINE,
  CHIP_PREMIUM,
  CHIP_PREMIUM_ON_AMBER,
  CHIP_PREMIUM_ON_EMERALD,
} from "./_components/design";

type Tab = "top" | "live" | "accumulators" | "performance" | "leagues" | "standings" | "oracle" | "chat" | "bankroll" | "slipbuilder" | "dailypicks" | "oddscalc" | "verified" | "results" | "backtest" | "valuebets";

interface FeaturedBlock {
  slug: string;
  label: string;
  fixtures: FixtureLite[];
  upcoming: FixtureLite[];
  results: FixtureLite[];
}

interface TopFeedDiagnostics {
  status: "available" | "partial" | "unavailable";
  requestedDays: number;
  successfulDays: number;
  unavailableDays: string[];
  fixturesReceived: number;
  fixturesMapped: number;
  fallbackLeagues: string[];
}

interface TopData {
  featured: FeaturedBlock[];
  extra: FeaturedBlock[];
  live: FixtureLite[];
  liveCount: number;
  sourceDiagnostics?: TopFeedDiagnostics;
}

interface LiveData {
  live: FixtureLite[];
  liveCount: number;
  updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeFixture(value: unknown): FixtureLite | null {
  if (!isRecord(value)) return null;
  const home = value.home;
  const away = value.away;
  if (
    typeof value.id !== "string" || !value.id ||
    typeof value.leagueSlug !== "string" ||
    typeof value.leagueName !== "string" ||
    typeof value.date !== "string" ||
    (value.state !== "pre" && value.state !== "in" && value.state !== "post") ||
    !isRecord(home) || typeof home.name !== "string" ||
    !isRecord(away) || typeof away.name !== "string"
  ) {
    return null;
  }

  const normalizeTeam = (team: Record<string, unknown>, homeAway: "home" | "away") => ({
    id: typeof team.id === "string" ? team.id : `${homeAway}-${team.name}`,
    name: team.name as string,
    shortName: typeof team.shortName === "string" ? team.shortName : team.name as string,
    abbrev: typeof team.abbrev === "string" ? team.abbrev : (team.name as string).slice(0, 3).toUpperCase(),
    logo: typeof team.logo === "string" ? team.logo : null,
    color: typeof team.color === "string" ? team.color : null,
    score: typeof team.score === "string" || typeof team.score === "number" ? String(team.score) : null,
    homeAway,
    ...(typeof team.record === "string" || team.record === null ? { record: team.record } : {}),
    ...(typeof team.form === "string" || team.form === null ? { form: team.form } : {}),
  });

  return {
    id: value.id,
    leagueSlug: value.leagueSlug,
    leagueName: value.leagueName,
    date: value.date,
    state: value.state,
    statusDetail: typeof value.statusDetail === "string" ? value.statusDetail : "",
    ...(typeof value.clock === "string" ? { clock: value.clock } : {}),
    venue: typeof value.venue === "string" ? value.venue : null,
    neutralSite: value.neutralSite === true,
    home: normalizeTeam(home, "home"),
    away: normalizeTeam(away, "away"),
    odds: isRecord(value.odds) ? value.odds as FixtureLite["odds"] : null,
    ...(typeof value.matchweek === "number" ? { matchweek: value.matchweek } : {}),
  };
}

function normalizeFixtures(value: unknown): FixtureLite[] {
  return Array.isArray(value)
    ? value.map(normalizeFixture).filter((fixture): fixture is FixtureLite => fixture !== null)
    : [];
}

function normalizeBlocks(value: unknown): FeaturedBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate): FeaturedBlock[] => {
    if (
      !isRecord(candidate) ||
      typeof candidate.slug !== "string" || !candidate.slug ||
      typeof candidate.label !== "string" || !candidate.label
    ) {
      return [];
    }

    const fixtures = normalizeFixtures(candidate.fixtures);
    const upcoming = Array.isArray(candidate.upcoming)
      ? normalizeFixtures(candidate.upcoming)
      : fixtures.filter((fixture) => fixture.state !== "post");
    const results = Array.isArray(candidate.results)
      ? normalizeFixtures(candidate.results)
      : fixtures.filter((fixture) => fixture.state === "post");

    return [{ slug: candidate.slug, label: candidate.label, fixtures, upcoming, results }];
  });
}

function normalizeTopDiagnostics(value: unknown): TopFeedDiagnostics | undefined {
  if (!isRecord(value) ||
    (value.status !== "available" && value.status !== "partial" && value.status !== "unavailable")) {
    return undefined;
  }
  const finiteNumber = (candidate: unknown) =>
    typeof candidate === "number" && Number.isFinite(candidate) ? candidate : 0;
  return {
    status: value.status,
    requestedDays: finiteNumber(value.requestedDays),
    successfulDays: finiteNumber(value.successfulDays),
    unavailableDays: Array.isArray(value.unavailableDays)
      ? value.unavailableDays.filter((day): day is string => typeof day === "string")
      : [],
    fixturesReceived: finiteNumber(value.fixturesReceived),
    fixturesMapped: finiteNumber(value.fixturesMapped),
    fallbackLeagues: Array.isArray(value.fallbackLeagues)
      ? value.fallbackLeagues.filter((slug): slug is string => typeof slug === "string")
      : [],
  };
}

function normalizeTopData(value: unknown): TopData {
  if (!isRecord(value) || !Array.isArray(value.featured) || !Array.isArray(value.extra)) {
    throw new Error("The top feed returned an invalid response.");
  }

  const live = normalizeFixtures(value.live);
  const sourceDiagnostics = normalizeTopDiagnostics(value.sourceDiagnostics);
  return {
    featured: normalizeBlocks(value.featured),
    extra: normalizeBlocks(value.extra),
    live,
    liveCount: typeof value.liveCount === "number" && Number.isFinite(value.liveCount)
      ? value.liveCount
      : live.length,
    ...(sourceDiagnostics ? { sourceDiagnostics } : {}),
  };
}

interface TopLeaguePill {
  slug: string;
  name: string;
  logo: string;
}

const TOP_LEAGUE_PILL_DEFINITIONS: TopLeaguePill[] = [
  { slug: "fifa.world", name: "World Cup", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/4.png" },
  { slug: "eng.1", name: "Premier League", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/23.png" },
  { slug: "esp.1", name: "LaLiga", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/15.png" },
  { slug: "ita.1", name: "Serie A", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/12.png" },
  { slug: "fra.1", name: "Ligue 1", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/9.png" },
  { slug: "ger.1", name: "Bundesliga", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/10.png" },
  { slug: "uefa.champions", name: "UCL", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/2.png" },
  { slug: "uefa.europa", name: "Europa", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/2310.png" },
  { slug: "conmebol.libertadores", name: "Libertadores", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/58.png" },
  { slug: "usa.1", name: "MLS", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/19.png" },
  { slug: "bra.1", name: "Série A", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/85.png" },
  { slug: "mex.1", name: "Liga MX", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/22.png" },
  { slug: "arg.1", name: "Liga Pro", logo: "https://a.espncdn.com/i/leaguelogos/soccer/500/1.png" },
];

const TOP_LEAGUE_PILL_BY_SLUG = new Map(
  TOP_LEAGUE_PILL_DEFINITIONS.map((pill) => [pill.slug, pill]),
);
const EUROPE_TOP_FIVE_SLUGS = new Set<string>(EUROPE_TOP_FIVE_ORDER);
const TOP_LEAGUE_PILLS: TopLeaguePill[] = [
  ...EUROPE_TOP_FIVE_ORDER
    .map((slug) => TOP_LEAGUE_PILL_BY_SLUG.get(slug))
    .filter((pill): pill is TopLeaguePill => pill !== undefined),
  ...TOP_LEAGUE_PILL_DEFINITIONS.filter((pill) => !EUROPE_TOP_FIVE_SLUGS.has(pill.slug)),
];

function LeagueCrest({
  src,
  name,
  size,
}: {
  src: string;
  name: string;
  size: number;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) {
    const initials = name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
    return (
      <span
        aria-label={`${name} badge unavailable`}
        className="inline-flex shrink-0 items-center justify-center rounded-full bg-slate-800 text-[8px] font-bold text-slate-300 ring-1 ring-white/10"
        style={{ width: size, height: size }}
      >
        {initials}
      </span>
    );
  }
  return (
    <Image
      src={src}
      alt={name}
      width={size}
      height={size}
      className="object-contain opacity-90"
      unoptimized
      onError={() => setFailedSrc(src)}
    />
  );
}

const ALL_TABS: readonly Tab[] = ["top", "live", "accumulators", "performance", "leagues", "standings", "oracle", "chat", "bankroll", "slipbuilder", "dailypicks", "oddscalc", "verified", "results", "backtest", "valuebets"];

// ─── Shared /api/top client cache ─────────────────────────────────────────────
// Both the Top Matches feed and the Live tab read the same endpoint, and the
// Live tab polls it. Without coordination, switching tabs or a slow response
// stacked overlapping requests on top of each other. One in-flight request is
// shared by every caller, and a short TTL serves tab switches from memory.
const TOP_TTL_MS = 20_000;
let topCache: { at: number; data: TopData } | null = null;
let topInFlight: Promise<TopData> | null = null;

function fetchTop(): Promise<TopData> {
  if (topCache && Date.now() - topCache.at < TOP_TTL_MS) {
    return Promise.resolve(topCache.data);
  }
  if (topInFlight) return topInFlight;

  topInFlight = fetch("/api/top")
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json() as Promise<unknown>;
    })
    .then((payload) => {
      const data = normalizeTopData(payload);
      topCache = { at: Date.now(), data };
      return data;
    })
    .finally(() => { topInFlight = null; });

  return topInFlight;
}

// The live endpoint is deliberately separate from the much heavier Top feed.
// Share an in-flight poll so a visibility event cannot overlap the timer tick.
let liveInFlight: Promise<LiveData> | null = null;

function fetchLive(): Promise<LiveData> {
  if (liveInFlight) return liveInFlight;

  liveInFlight = fetch("/api/live", { cache: "no-store" })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<LiveData>;
    })
    .finally(() => { liveInFlight = null; });

  return liveInFlight;
}


export default function Home() {
  const [tab, setTab] = useState<Tab>("top");
  const [selected, setSelected] = useState<FixtureLite | null>(null);
  const [selectedLeagueSlug, setSelectedLeagueSlug] = useState<string | null>(null);
  const [showTodayOnly, setShowTodayOnly] = useState(false);

  // Support in-app navigation events (e.g. Standings "View Fixtures →" button)
  useEffect(() => {
    const onTabEvent = (e: Event) => {
      const detail = (e as CustomEvent<string>).detail;
      // "fixtures" is a legacy alias for the league fixture browser
      const target: Tab | null = detail === "fixtures" ? "leagues" : (ALL_TABS as readonly string[]).includes(detail) ? (detail as Tab) : null;
      if (target) setTab(target);
    };
    window.addEventListener("gigi-tab", onTabEvent);
    return () => window.removeEventListener("gigi-tab", onTabEvent);
  }, []);

  return (
    <div
      className="min-h-screen bg-[#05070d] text-slate-100"
      style={{ backgroundColor: "#05070d", backgroundImage: "none" }}
    >
      <div
        className="relative z-10 min-h-screen bg-[#05070d]"
        style={{ backgroundColor: "#05070d", backgroundImage: "none" }}
      >
        <Header tab={tab} setTab={setTab} />

        {/* LEAGUE CHIPS — only on Top Matches tab */}
        {tab === "top" && (
          <div className="sticky top-[76px] z-30 bg-gradient-to-b from-[#05070d]/90 via-[#0a0c12]/95 to-[#05070d]/90 backdrop-blur-xl border-b border-white/[0.05] py-3 px-4 overflow-x-auto scrollbar-none shadow-[0_4px_30px_-10px_rgba(0,0,0,0.8)]">
            <div className="mx-auto flex max-w-7xl items-center gap-2">
              {/* All filter */}
              <button
                onClick={() => { setSelectedLeagueSlug(null); setShowTodayOnly(false); }}
                className={`${CHIP_PREMIUM} px-3.5 py-2 text-sm font-medium tracking-wide ${
                  selectedLeagueSlug === null && !showTodayOnly ? CHIP_PREMIUM_ON_AMBER : "bg-white/[0.05] text-slate-300 hover:bg-white/[0.1] hover:text-white border-white/[0.08]"
                }`}
              >
                All
              </button>
              {/* Today filter */}
              <button
                onClick={() => { setShowTodayOnly(true); setSelectedLeagueSlug(null); }}
                className={`${CHIP_PREMIUM} px-3.5 py-2 text-sm font-medium tracking-wide ${
                  showTodayOnly ? CHIP_PREMIUM_ON_EMERALD : "bg-white/[0.05] text-slate-300 hover:bg-white/[0.1] hover:text-white border-white/[0.08]"
                }`}
              >
                <span className="relative flex h-2 w-2 mr-1.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                </span>
                Today
              </button>
              {/* Elegant separator */}
              <div className="h-5 w-px bg-gradient-to-b from-transparent via-white/10 to-transparent mx-0.5 shrink-0" />
              {/* League pills */}
              {TOP_LEAGUE_PILLS.map((lg) => (
                <button
                  key={lg.slug}
                  onClick={() => {
                    setSelectedLeagueSlug(lg.slug);
                    const el = document.getElementById(`league-sec-${lg.slug}`);
                    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
                  }}
                  className={`${CHIP_PREMIUM} px-3 py-1.5 text-sm font-medium tracking-wide ${
                    selectedLeagueSlug === lg.slug ? CHIP_PREMIUM_ON_AMBER : "bg-white/[0.05] text-slate-300 hover:bg-white/[0.1] hover:text-white border-white/[0.08]"
                  }`}
                >
                  <LeagueCrest src={lg.logo} name={lg.name} size={16} />
                  <span className="ml-1.5">{lg.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <main className="mx-auto max-w-7xl px-4 py-8">
          {/* Install affordance lives on the hub, not in a feature: this is the
              page the installed icon launches into. It renders nothing once
              installed or dismissed. */}
          <InstallBanner />
          <ErrorBoundary key={tab}>
            {tab === "top" && (
              <TopFeed
                onSelect={setSelected}
                filterSlug={selectedLeagueSlug}
                onClearFilter={() => { setSelectedLeagueSlug(null); setShowTodayOnly(false); }}
                showTodayOnly={showTodayOnly}
                onClearToday={() => setShowTodayOnly(false)}
              />
            )}
            {tab === "live" && <LivePage onSelect={setSelected} />}
            {tab === "accumulators" && <AccumulatorPage />}
            {tab === "performance" && <PerformanceDashboard />}
            {tab === "leagues" && <LeagueBrowser onSelect={setSelected} />}
            {tab === "standings" && <StandingsView />}
            {tab === "oracle" && <ManualOracle />}
            {tab === "chat" && <ChatAssistant />}
            {tab === "bankroll" && <BankrollTracker />}
            {tab === "dailypicks" && <DailyPicksPage />}
            {tab === "oddscalc" && <OddsCalculator />}
            {tab === "verified" && <VerifiedPage />}
            {tab === "results" && <ResultsPage onSelect={setSelected} />}
            {tab === "backtest" && <BacktestDashboard />}
            {tab === "valuebets" && <ValueBetsPage />}
          </ErrorBoundary>
        </main>

        {selected ? (
          <ErrorBoundary>
            <MatchDetail fixture={selected} onClose={() => setSelected(null)} />
          </ErrorBoundary>
        ) : null}

        <footer className="bg-slate-900 py-4 text-center text-xs text-slate-300 font-mono">
          ĞIGI GIVØ Proprietary Sportsbook Engine · Real Data Mesh · Simulated Engines Clearly Labelled
        </footer>
      </div>
    </div>
  );
}

// --------------- LIVE PAGE ---------------
function LivePage({ onSelect }: { onSelect: (fx: FixtureLite) => void }) {
  const [live, setLive] = useState<FixtureLite[]>([]);
  const [recent, setRecent] = useState<FixtureLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [liveError, setLiveError] = useState(false);

  useEffect(() => {
    let cancelled = false;

    function loadLive() {
      if (typeof document !== "undefined" && document.hidden) return;
      fetchLive()
        .then((data) => {
          if (cancelled) return;
          // The API already applies this comparator. Sorting again is a cheap
          // client-side safety net and keeps the contract explicit here too.
          setLive(
            [...(data.live ?? [])].sort((a, b) =>
              compareFixturesByPriority(a, b, (fixture) => fixture.date),
            ),
          );
          setLiveError(false);
          setLoading(false);
        })
        .catch(() => {
          if (cancelled) return;
          // Preserve the previous successful scores during a transient outage;
          // never turn a provider error into a false "No live matches" result.
          setLiveError(true);
          setLoading(false);
        });
    }

    // The secondary schedule is not live data, so load it once from the cached
    // Top feed rather than rebuilding that expensive feed on every poll.
    fetchTop()
      .then((data) => {
        if (cancelled) return;
        const finished = (data.featured ?? [])
          .flatMap((block) => block.fixtures.filter((fixture) => fixture.state === "post"))
          .slice(0, 8);
        const upcoming = (data.featured ?? [])
          .flatMap((block) => block.upcoming ?? [])
          .slice(0, 8);
        setRecent([...finished, ...upcoming].sort(compareLeaguePriority));
      })
      .catch(() => undefined);

    loadLive();
    const timer = setInterval(loadLive, 15_000);
    const onVisible = () => { if (!document.hidden) loadLive(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (loading) return <LoadingGrid label="Checking live matches worldwide…" />;

  return (
    <div className="space-y-8">
      {live.length > 0 ? (
        <div>
          <div className="mb-3 inline-flex items-center gap-2 bg-slate-900 rounded-lg px-3 py-1.5">
            <span className="relative flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
              <span className="relative inline-flex h-3 w-3 rounded-full bg-rose-500" />
            </span>
            <h2 className="text-sm font-bold text-white">LIVE NOW — {live.length} Match{live.length > 1 ? "es" : ""} In-Play</h2>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {live.map((fx, i) => (
              <FixtureCard key={`live-${fx.id}`} fx={fx} onSelect={onSelect} live accentIndex={i} />
            ))}
          </div>
        </div>
      ) : liveError ? (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-10 text-center">
          <div className="mb-2 text-lg font-bold text-amber-200">Live scores are temporarily unavailable</div>
          <p className="text-sm text-amber-100/70 font-mono">Keeping the last good result and retrying automatically every 15 seconds.</p>
        </div>
      ) : (
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-lg font-bold text-slate-300 mb-2">No matches are live right now</div>
          <p className="text-sm text-slate-400 font-mono">Live scores auto-refresh every 15 seconds. Check back during match hours.</p>
        </div>
      )}

      {liveError && live.length > 0 && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200 font-mono">
          Live refresh is temporarily unavailable. Showing the last successful scores and retrying automatically.
        </div>
      )}

      {recent.length > 0 && (
        <div>
          <div className="mb-3 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h2 className="text-sm font-bold text-white">Today&apos;s Schedule & Recent Results</h2>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {recent.map((fx, i) => (
              <FixtureCard key={`recent-${fx.leagueSlug}-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Header({ tab, setTab }: { tab: Tab; setTab: (t: Tab) => void }) {
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);

  const mainTabs: Array<{ id: Tab; label: string }> = [
    { id: "top", label: "Top Matches" },
    { id: "live", label: "Live" },
    { id: "leagues", label: "All Leagues" },
    { id: "standings", label: "Standings" },
  ];

  const menuTabs: Array<{ id: Tab; label: string; desc: string }> = [
    { id: "accumulators", label: "Accumulators",  desc: "High-hit, value bets & bankroll" },
    { id: "performance",  label: "Performance",   desc: "Track record & accuracy stats" },
    { id: "backtest",     label: "⚡ Backtest",    desc: "Live engine accuracy on real finished matches" },
    { id: "valuebets",    label: "💰 Value Bets", desc: "Track value bets & post-match P&L verification" },
    { id: "dailypicks",   label: "Daily Picks",   desc: "Today's best picks across all leagues" },
    { id: "results",      label: "Results",       desc: "Recent finished matches across leagues" },
    { id: "verified",     label: "Verification",  desc: "Post-match auto-verified oracle picks" },
    { id: "oracle",       label: "Oracle Search", desc: "Search & analyse any fixture" },
    { id: "oddscalc",     label: "Odds Calculator", desc: "Convert odds, dutching, hedging" },
    { id: "chat",         label: "Ask Anything",  desc: "Web search chat assistant" },
  ];

  const activeInMenu = menuTabs.some((t) => t.id === tab);

  return (
    <>
      <header className="sticky top-0 z-40 backdrop-blur-2xl bg-[#0a0c12]/70 border-b border-white/[0.06] shadow-[0_12px_40px_-12px_rgba(245,158,11,0.12)]">
        {/* Premium top glow line */}
        <div className={GOLD_GLOW_LINE} />

        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:py-3.5">
          {/* Brand mark */}
          <a href="#" onClick={(e) => { e.preventDefault(); setTab("top"); }} className="flex items-center gap-3 group focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-300/60 rounded-xl">
            <div className="relative h-[42px] w-[42px] shrink-0">
              {/* "The Sports GG" — the literal letters G and G, outlined from
                  DejaVu Sans Bold so they are type, not hand-drawn arcs. Same
                  artwork as the PWA icons, re-proportioned to a 42px tile. */}
              <svg width="42" height="42" viewBox="0 0 512 512" fill="none" aria-label="Gigi Givo logo" className="rounded-[11px] drop-shadow-[0_0_12px_rgba(245,158,11,0.35)] group-hover:drop-shadow-[0_0_18px_rgba(245,158,11,0.55)] transition-all duration-300">
                <defs>
                  <linearGradient id="logoGrad" x1="0" y1="0" x2="0.3" y2="1">
                    <stop stopColor="#FDE68A" />
                    <stop offset="0.32" stopColor="#F59E0B" />
                    <stop offset="1" stopColor="#FF8C00" />
                  </linearGradient>
                  <clipPath id="logoClip">
                    <rect width="512" height="512" rx="112" />
                  </clipPath>
                </defs>
                <g clipPath="url(#logoClip)">
                  <rect width="512" height="512" fill="#05070d" />
                  <circle cx="256" cy="256" r="214" fill="none" stroke="#F59E0B" strokeWidth="2.5" opacity="0.11" />
                  <path d="M 42 256 A 214 214 0 0 1 470 256" fill="none" stroke="#F59E0B" strokeWidth="3" opacity="0.22" />
                  <path transform="translate(56.00 373.91) scale(0.15223 -0.15223) translate(-102 29)" d="M1530 111Q1386 41 1231.0 6.0Q1076 -29 911 -29Q538 -29 320.0 179.5Q102 388 102 745Q102 1106 324.0 1313.0Q546 1520 932 1520Q1081 1520 1217.5 1492.0Q1354 1464 1475 1409V1100Q1350 1171 1226.5 1206.0Q1103 1241 979 1241Q749 1241 624.5 1112.5Q500 984 500 745Q500 508 620.0 379.0Q740 250 961 250Q1021 250 1072.5 257.5Q1124 265 1165 281V571H930V829H1530Z" fill="url(#logoGrad)" />
                  <path transform="translate(238.61 373.91) scale(0.15223 -0.15223) translate(-102 29)" d="M1530 111Q1386 41 1231.0 6.0Q1076 -29 911 -29Q538 -29 320.0 179.5Q102 388 102 745Q102 1106 324.0 1313.0Q546 1520 932 1520Q1081 1520 1217.5 1492.0Q1354 1464 1475 1409V1100Q1350 1171 1226.5 1206.0Q1103 1241 979 1241Q749 1241 624.5 1112.5Q500 984 500 745Q500 508 620.0 379.0Q740 250 961 250Q1021 250 1072.5 257.5Q1124 265 1165 281V571H930V829H1530Z" fill="url(#logoGrad)" />
                </g>
              </svg>
              {/* Subtle ring */}
              <div className="absolute inset-0 rounded-[11px] ring-1 ring-inset ring-amber-300/20 group-hover:ring-amber-300/50 transition-all" />
            </div>
            <div className="leading-none">
              <h1 className="bg-gradient-to-r from-[#F59E0B] via-[#FFB84D] to-[#FF8C00] bg-clip-text font-mono text-[1.15rem] font-extrabold tracking-tight text-transparent leading-snug">
                ĞIGI GIVØ
              </h1>
              <div className="flex items-center gap-2 mt-1">
                <span className="relative flex h-1.5 w-1.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-60" />
                  <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-amber-400" />
                </span>
                <p className="text-[10px] text-slate-400 font-mono tracking-wide">Precision Sports Prediction Engine</p>
              </div>
            </div>
          </a>

          {/* Main nav — premium glass pill container */}
          <nav className={GLASS_PILL_CONTAINER + " max-w-full flex-nowrap overflow-x-auto scrollbar-none"} aria-label="Main navigation">
            {mainTabs.map((t) => (
              <button
                key={t.id}
                onClick={() => { setTab(t.id); setMenuOpen(false); }}
                className={`${NAV_PILL_PREMIUM} ${tab === t.id ? NAV_PILL_PREMIUM_ON : NAV_PILL_PREMIUM_OFF} px-3 py-2 text-[13px] sm:text-sm`}
                aria-current={tab === t.id ? "page" : undefined}
              >
                {t.label}
              </button>
            ))}
          </nav>
        </div>
      </header>

      {/* Menu button — refined glass pill */}
      <div className="fixed top-3.5 right-3.5 z-50">
        <button
          onClick={() => setMenuOpen((o) => !o)}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-label="Menu"
          className={`${NAV_PILL_PREMIUM} px-3.5 py-2.5 text-sm font-semibold ${
            activeInMenu ? "bg-gradient-to-br from-[#F59E0B] to-[#FF8C00] text-white shadow-[0_0_20px_-5px_rgba(245,158,11,0.5)] scale-105" : "bg-white/[0.06] text-slate-300 border border-transparent hover:bg-white/[0.1] hover:text-white hover:border-white/[0.08]"
          }`}
        >
          <span aria-hidden="true" className={`${menuOpen ? "text-lg leading-none" : "text-base leading-none"}`}>
            {menuOpen ? "✕" : "☰"}
          </span>
          <span className="hidden sm:inline ml-1.5">Menu</span>
        </button>

        {menuOpen && (
          <div className={`absolute right-0 top-full mt-3 w-64 max-h-[calc(100vh-6rem)] overflow-y-auto rounded-2xl ${GLASS_DROPDOWN} p-2 space-y-0.5`} role="menu">
            <div className="px-3 py-2 mb-1 text-[10px] font-mono text-slate-500 uppercase tracking-widest">Tools & Analytics</div>
            <button
              type="button"
              role="menuitem"
              title="ATP & WTA match predictions — surface-modified ELO, total games, set winner and projected scorelines"
              aria-label="Tennis Predictions — ATP and WTA match predictions"
              onClick={() => {
                router.push("/tennis");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">🎾 Tennis Predictions</div>
                <span className="rounded-full bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-cyan-300">NEW</span>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">ATP &amp; WTA — surface ELO, total games, set winner &amp; scorelines</div>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                router.push("/performance/modes");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} block w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="text-sm font-medium leading-tight">Ranking Mode Performance</div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Compare Classic, 12-Factor, Hybrid & Consensus</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="corner bets with 98 percent plus predicted hit rate"
              aria-label="Sure Bet Corners — corner bets with 98 percent plus predicted hit rate"
              onClick={() => {
                router.push("/sure-corners");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">🎯 Sure Bet Corners</div>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">corner bets with 98 percent plus predicted hit rate</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="goal, corner, card and penalty markets for the first 5 minutes"
              aria-label="First 5 Minutes — goal, corner, card and penalty markets for the first 5 minutes"
              onClick={() => {
                router.push("/first-5-minutes");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">⏱️ First 5 Minutes</div>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Goal, corner, card &amp; penalty markets for minutes 0–5</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="same-match 1X2 arbitrage opportunities using bookmaker prices"
              aria-label="Same-Match 1X2 Arbitrage opportunities"
              onClick={() => {
                router.push("/arbitrage");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">⚖️ Arbitrage</div>
                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-emerald-300">ARB</span>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Same-match 1X2 arbitrage based on bookmaker prices</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="most likely final scorelines from real pre-match statistics"
              aria-label="Correct Score — most likely final scoreline predictions"
              onClick={() => {
                router.push("/correct-score");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">⚽ Correct Score</div>
                <span className="rounded-full bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-cyan-300">NEW</span>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Most likely scorelines from real pre-match stats</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="historical accuracy and calibration for correct score predictions"
              aria-label="Correct Score Backtest — historical model accuracy"
              onClick={() => {
                router.push("/correct-score/backtest");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">📊 Correct Score Backtest</div>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Top 1/3/5 accuracy, MAE &amp; calibration</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="positive expected value bets across every source with optimal Kelly stakes"
              aria-label="Profit Maximizer — positive expected value bets across every source with optimal Kelly stakes"
              onClick={() => {
                router.push("/profit-maximizer");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">💰 Profit Maximizer</div>
                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-emerald-300">EV</span>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Positive EV bets across all sources, sized by Kelly</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="Value Accumulator — ranked tickets this week, best first"
              aria-label="Value Accumulator — ranked tickets this week, best first"
              onClick={() => {
                router.push("/value-accumulator");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="flex items-center justify-between">
                <div className="text-sm font-medium leading-tight">📈 Value Accumulator</div>
                <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase tracking-wider text-emerald-300">VA</span>
              </div>
              <div className="text-[11px] mt-0.5 leading-snug text-slate-500">Ranked tickets this week, best first</div>
            </button>
            <button
              type="button"
              role="menuitem"
              title="V4 Predictor — Rule-based EPL score predictor"
              aria-label="V4 Predictor — Rule-based EPL score predictor"
              onClick={() => {
                router.push("/v4-predictor");
                setMenuOpen(false);
              }}
              className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl`}
            >
              <div className="text-sm font-semibold">🔮 V4 Predictor</div>
              <div className="text-xs text-slate-400 mt-0.5">Rule-based EPL score predictor</div>
            </button>
            {menuTabs.map((t) => (
              <button
                key={t.id}
                role="menuitem"
                onClick={() => { setTab(t.id); setMenuOpen(false); }}
                className={`${MENU_ITEM} w-full px-4 py-3 text-left rounded-xl ${tab === t.id ? MENU_ITEM_ON : ""}`}
              >
                <div className="flex items-center justify-between">
                  <div className="text-sm font-medium leading-tight">{t.label}</div>
                  {tab === t.id && <span className="h-1.5 w-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.6)]" />}
                </div>
                <div className={`text-[11px] mt-0.5 leading-snug ${tab === t.id ? "text-slate-300" : "text-slate-500"}`}>{t.desc}</div>
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function LoadingGrid({ label }: { label: string }) {
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-3">
        <span className="relative flex h-3 w-3">
          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-amber-400 opacity-75" />
          <span className="relative inline-flex h-3 w-3 rounded-full bg-amber-500" />
        </span>
        <span className="animate-pulse font-mono text-sm text-amber-300">{label}</span>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="overflow-hidden rounded-lg border border-slate-700 bg-slate-900 p-3">
            <div className="mb-3 flex items-center justify-between">
              <div className="h-2.5 w-20 animate-pulse bg-slate-800 rounded" />
              <div className="h-2.5 w-10 animate-pulse bg-slate-800 rounded" />
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="h-5 w-5 animate-pulse bg-slate-800 rounded-full" />
                <div className="h-3 flex-1 animate-pulse bg-slate-800 rounded" />
                <div className="h-3 w-5 animate-pulse bg-slate-800 rounded" />
              </div>
              <div className="flex items-center gap-2">
                <div className="h-5 w-5 animate-pulse bg-slate-800 rounded-full" />
                <div className="h-3 flex-1 animate-pulse bg-slate-800 rounded" />
                <div className="h-3 w-5 animate-pulse bg-slate-800 rounded" />
              </div>
            </div>
            <div className="mt-3 h-2 w-24 animate-pulse bg-slate-800 rounded border-t border-slate-700 pt-2" />
          </div>
        ))}
      </div>
    </div>
  );
}

// --------------- TOP FEED ---------------
function TopFeed({
  onSelect,
  filterSlug,
  onClearFilter,
  showTodayOnly = false,
  onClearToday,
}: {
  onSelect:      (fx: FixtureLite) => void;
  filterSlug:    string | null;
  onClearFilter: () => void;
  showTodayOnly?: boolean;
  onClearToday?:  () => void;
}) {
  const [data, setData] = useState<TopData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  // Fixtures loaded from /api/fixtures when a chip points to a league with no today matches.
  // Keyed by league slug so stale data is never shown for a different chip.
  const [chipData, setChipData] = useState<{ slug: string; upcoming: FixtureLite[]; results: FixtureLite[]; label: string } | null>(null);
  const { todayUtc, mounted } = useUtcClock();

  const retryTop = useCallback(() => {
    setLoadError(false);
    setRetryCount((count) => count + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchTop()
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setLoadError(false);
      })
      .catch(() => {
        if (cancelled) return;
        setData(null);
        setLoadError(true);
      });
    return () => { cancelled = true; };
  }, [retryCount]);

  // When a chip is selected, check if that league has data in top feed.
  // If not (off-season / no today's match), load full fixture schedule instead.
  const needsChipFixtures = useMemo(() => {
    if (!filterSlug || !data) return false;
    const block = data.featured.find((b) => b.slug === filterSlug);
    const hasMatches = block && ((block.upcoming?.length ?? 0) > 0 || (block.results?.length ?? 0) > 0);
    return !hasMatches;
  }, [filterSlug, data]);

  useEffect(() => {
    if (!filterSlug || !needsChipFixtures) return;

    // No today matches — load full fixture schedule (60-day window)
    const pill = TOP_LEAGUE_PILLS.find((p) => p.slug === filterSlug);
    let cancelled = false;
    fetch(`/api/fixtures?league=${filterSlug}`)
      .then((r) => r.json())
      .then((d: { upcoming: FixtureLite[]; results: FixtureLite[]; league?: { name: string } }) => {
        if (cancelled) return;
        setChipData({
          slug:     filterSlug,
          upcoming: d.upcoming ?? [],
          results:  d.results  ?? [],
          label:    d.league?.name ?? pill?.name ?? filterSlug,
        });
      })
      .catch(() => {
        if (cancelled) return;
        setChipData({ slug: filterSlug, upcoming: [], results: [], label: pill?.name ?? filterSlug });
      });
    return () => { cancelled = true; };
  }, [filterSlug, needsChipFixtures]);

  const chipFixtures = needsChipFixtures && chipData && chipData.slug === filterSlug ? chipData : null;
  const chipLoading  = needsChipFixtures && !chipFixtures;

  // UTC day is computed in useUtcClock() after mount and refreshed every minute.
  const todayStr = todayUtc ?? "";

  // Today must be one globally sorted list. Combine `featured` and `extra`
  // before filtering and sorting so the source array cannot override a
  // league's Home Feed tier or kickoff order.
  //
  // MEMOISED because this spreads every block and allocates two filtered arrays
  // per block. It used to run on every render, and this component re-renders on
  // the 60 s UTC clock tick (`useUtcClock`) and the 15 s live poll — up to five
  // times a minute for data that only changes when `data`, `showTodayOnly`,
  // `filterSlug` or the calendar day change.
  //
  // `todayStr` IS a dependency even though it is derived, and omitting it would
  // be a real bug: `filterToday` compares against it, and it flips at UTC
  // midnight while every other input stays identical. Without it the "Today"
  // tab would keep showing yesterday's fixtures until the user toggled a filter.
  // It changes only when the day rolls over, so the memo still holds across
  // the poll ticks that motivated this change.
  const filteredBlocks = useMemo(() => {
    const filterToday = (fx: FixtureLite) => utcDateKey(fx.date) === todayStr;
    const keep = showTodayOnly ? filterToday : () => true;
    // `data` is null on the first paint and while the Top Feed is unavailable.
    // Both memos below run unconditionally — hooks must never sit behind the
    // loading/error early-return, which is what threw
    // React error #310 ("Rendered more hooks than during the previous render")
    // the moment /api/top answered.
    const source: FeaturedBlock[] = !data
      ? []
      : showTodayOnly
        ? [...data.featured, ...data.extra]
        : filterSlug
          ? data.featured.filter((b) => b.slug === filterSlug)
          : data.featured;

    return source
      .map((b) => ({
        ...b,
        upcoming: (b.upcoming ?? []).filter(keep),
        results:  (b.results  ?? []).filter(keep),
      }))
      .filter((b) => b.upcoming.length > 0 || b.results.length > 0)
      .sort(compareHomeFeedBlocks);
  }, [data, showTodayOnly, filterSlug, todayStr]);

  const todayMatchCount = useMemo(
    () =>
      showTodayOnly
        ? filteredBlocks.reduce(
            (count, block) => count + block.upcoming.length + block.results.length,
            0,
          )
        : 0,
    [filteredBlocks, showTodayOnly],
  );

  // All hooks are above this line — the early returns below are safe.
  if (loadError) {
    return (
      <div role="alert" className="rounded-xl border border-amber-500/30 bg-slate-900/90 p-8 text-center">
        <h2 className="text-lg font-bold text-amber-200">Top Feed is temporarily unavailable</h2>
        <p className="mt-2 text-sm text-slate-400">
          We couldn&apos;t load the fixture feed. Your home page is safe; try again in a moment.
        </p>
        <button
          type="button"
          onClick={retryTop}
          className="mt-4 rounded-lg border border-amber-400/40 bg-amber-400/15 px-4 py-2 text-sm font-semibold text-amber-200 transition hover:bg-amber-400/25"
        >
          Retry Top Feed
        </button>
      </div>
    );
  }
  if (!data) return <LoadingGrid label="Connecting to Football Data Mesh…" />;
  if (showTodayOnly && !mounted) return <LoadingGrid label="Loading today's fixtures…" />;

  const sourceDiagnostics = data.sourceDiagnostics;
  return (
    <div className="space-y-10">
      {sourceDiagnostics?.status === "unavailable" ? (
        <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
          <strong>ESPN fixture feed is unavailable.</strong>{" "}
          {sourceDiagnostics.fallbackLeagues.length > 0
            ? `Showing OpenFootball schedule fallback for ${sourceDiagnostics.fallbackLeagues.join(", ")}.`
            : "No fallback fixtures were available; the feed will retry after its short failure window."}
          <span className="ml-1 text-amber-100/70">
            ({sourceDiagnostics.successfulDays}/{sourceDiagnostics.requestedDays} daily scoreboards answered.)
          </span>
        </div>
      ) : sourceDiagnostics?.status === "partial" ? (
        <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
          ESPN returned {sourceDiagnostics.successfulDays} of {sourceDiagnostics.requestedDays} daily scoreboards.
          {sourceDiagnostics.unavailableDays.length > 0
            ? ` Missing dates: ${sourceDiagnostics.unavailableDays.slice(0, 4).join(", ")}${sourceDiagnostics.unavailableDays.length > 4 ? "…" : ""}.`
            : " Some fixtures may be missing while the feed retries."}
        </div>
      ) : sourceDiagnostics?.status === "available" &&
        sourceDiagnostics.fixturesReceived > 0 && sourceDiagnostics.fixturesMapped === 0 ? (
        <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
          ESPN returned {sourceDiagnostics.fixturesReceived} event(s), but none mapped to the Top Matches competitions.
          Check the competition slug/name mapping in the global scoreboard.
        </div>
      ) : null}

      {/* Active filter banners */}
      {showTodayOnly && (
        <div className="flex items-center justify-between rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-4 py-2 text-sm text-emerald-200">
          <span className="flex items-center gap-2">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            <strong>Today — {todayStr}</strong>
            <span className="text-emerald-300/70 text-xs">({todayMatchCount} matches)</span>
          </span>
          <button onClick={onClearToday} className={`${OUTLINE_NEUTRAL} px-3 py-1 text-xs font-mono`}>
            Show All ✕
          </button>
        </div>
      )}
      {filterSlug && !showTodayOnly ? (
        <div className="flex items-center justify-between rounded-lg bg-slate-900 px-4 py-2 text-sm text-amber-200">
          <span>Filtering: <strong>{TOP_LEAGUE_PILLS.find((p) => p.slug === filterSlug)?.name ?? filterSlug}</strong></span>
          <button onClick={onClearFilter} className={`${OUTLINE_NEUTRAL} px-3 py-1 text-xs font-mono`}>
            Show All ✕
          </button>
        </div>
      ) : null}

      {/* League chip selected but no today's matches → show full fixture schedule */}
      {filterSlug && !showTodayOnly && chipLoading && (
        <LoadingGrid label="Loading fixture schedule…" />
      )}
      {filterSlug && !showTodayOnly && !chipLoading && chipFixtures && (
        <div className="space-y-6">
          {chipFixtures.upcoming.length === 0 && chipFixtures.results.length === 0 ? (
            <div className="bg-slate-900 rounded-lg p-8 text-center">
              <div className="text-2xl mb-3">📅</div>
              <div className="text-sm font-bold text-slate-300 mb-2">{chipFixtures.label}</div>
              <p className="text-xs text-slate-400 font-mono">No fixtures found. This league may be in pre-season or the schedule hasn&apos;t been released yet.</p>
            </div>
          ) : (
            <>
              {chipFixtures.upcoming.length > 0 && (
                <div className="space-y-3">
                  <div className="inline-block bg-slate-900 rounded-lg px-3 py-1.5">
                    <h2 className="text-sm font-bold text-white">{chipFixtures.label} — Upcoming ({chipFixtures.upcoming.length})</h2>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {chipFixtures.upcoming.map((fx, i) => (
                      <FixtureCard key={fx.id} fx={fx} onSelect={onSelect} accentIndex={i} />
                    ))}
                  </div>
                </div>
              )}
              {chipFixtures.results.length > 0 && (
                <div className="space-y-3">
                  <div className="inline-block bg-slate-900 rounded-lg px-3 py-1.5">
                    <h2 className="text-sm font-bold text-white">Recent Results ({chipFixtures.results.length})</h2>
                  </div>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                    {chipFixtures.results.map((fx, i) => (
                      <FixtureCard key={fx.id} fx={fx} onSelect={onSelect} accentIndex={i} />
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {!filterSlug && !showTodayOnly && <ValueAlerts />}

      {filteredBlocks.length === 0 && showTodayOnly && (
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-lg font-bold text-slate-300 mb-2">No matches found for today</div>
          <p className="text-sm text-slate-400 font-mono">Check back later or view all upcoming matches.</p>
        </div>
      )}

      {/* Nothing anywhere: the feed answered but carried no fixtures at all.
          Without this the tab rendered an empty page, which reads as a broken
          app rather than an upstream outage. */}
      {filteredBlocks.length === 0 && !showTodayOnly && !filterSlug && (
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-2xl mb-3">⚽</div>
          <div className="text-lg font-bold text-slate-300 mb-2">No matches available right now</div>
          <p className="text-sm text-slate-400 font-mono">
            The live data feed returned no fixtures. Scores and fixtures refresh automatically — check back in a few minutes.
          </p>
        </div>
      )}

      {/* Only show filtered blocks if chip has today's data (not independently loaded) */}
      {(!filterSlug || !chipFixtures) && filteredBlocks.map((block) => {
        const up = block.upcoming ?? block.fixtures.filter((f) => f.state !== "post");
        const res = block.results ?? block.fixtures.filter((f) => f.state === "post");
        if (up.length === 0 && res.length === 0) return null;
        const pill = TOP_LEAGUE_PILLS.find((p) => p.slug === block.slug);
        return (
          <section id={`league-sec-${block.slug}`} key={block.slug} className="scroll-mt-36 space-y-4">
            <div className="inline-flex items-center gap-2 bg-slate-900 rounded-lg px-3 py-1.5">
              {pill && (
                <LeagueCrest src={pill.logo} name={block.label} size={20} />
              )}
              <h2 className="text-sm font-bold text-white">{block.label}</h2>
              {up.length > 0 && (
                <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-300 font-mono font-medium">
                  {up.length} upcoming
                </span>
              )}
              {res.length > 0 && (
                <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300 font-mono font-medium">
                  {res.length} results
                </span>
              )}
            </div>

            {up.length > 0 && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {up.map((fx, i) => (
                  <FixtureCard key={`${block.slug}-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
                ))}
              </div>
            )}

            {res.length > 0 && (
              <div>
                <div className="mb-2 inline-block bg-slate-800 rounded px-2 py-1 text-[11px] font-mono text-slate-400">
                  Recent Results
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                  {res.map((fx, i) => (
                    <FixtureCard key={`res-${block.slug}-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
                  ))}
                </div>
              </div>
            )}
          </section>
        );
      })}

      {!filterSlug && !showTodayOnly && data.extra.length > 0 && (
        <section className="pt-4 border-t border-slate-700">
          <div className="mb-3 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h2 className="text-sm font-bold text-white">More Leagues</h2>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {data.extra
              .flatMap((b) => b.fixtures)
              .sort(compareHomeFeedFixtures)
              .slice(0, 12)
              .map((fx, i) => (
                <FixtureCard key={`extra-${fx.leagueSlug}-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
              ))}
          </div>
        </section>
      )}
    </div>
  );
}

// --------------- ALL LEAGUES ---------------
function LeagueBrowser({ onSelect }: { onSelect: (fx: FixtureLite) => void }) {
  const [byRegion, setByRegion] = useState<Record<string, LeagueDef[]> | null>(null);
  const [activeLeague, setActiveLeague] = useState<LeagueDef | null>(null);
  const [upcoming, setUpcoming] = useState<FixtureLite[]>([]);
  const [results, setResults] = useState<FixtureLite[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadingFx, setLoadingFx] = useState(false);
  const [search, setSearch] = useState("");

  useEffect(() => {
    fetch("/api/leagues")
      .then((r) => r.json())
      .then((d: { byRegion: Record<string, LeagueDef[]> }) => setByRegion(d.byRegion ?? {}))
      .catch(() => setByRegion({}));
  }, []);

  const loadLeague = useCallback((lg: LeagueDef) => {
    setActiveLeague(lg);
    setUpcoming([]);
    setResults([]);
    setLoaded(false);
    setLoadingFx(true);
    setTimeout(() => {
      const el = document.getElementById("league-fixtures");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 100);
    fetch(`/api/fixtures?league=${lg.slug}`)
      .then((r) => r.json())
      .then((d: { upcoming: FixtureLite[]; results: FixtureLite[] }) => {
        setUpcoming(d.upcoming ?? []);
        setResults(d.results ?? []);
        setLoaded(true);
      })
      .catch(() => { setUpcoming([]); setResults([]); setLoaded(true); })
      .finally(() => setLoadingFx(false));
  }, []);

  const filtered = useMemo(() => {
    if (!byRegion) return null;
    if (!search.trim()) return byRegion;
    const q = search.toLowerCase();
    const out: Record<string, LeagueDef[]> = {};
    for (const [region, lgs] of Object.entries(byRegion)) {
      const m = lgs.filter((l) => l.name.toLowerCase().includes(q) || region.toLowerCase().includes(q));
      if (m.length) out[region] = m;
    }
    return out;
  }, [byRegion, search]);

  if (!filtered) return <LoadingGrid label="Loading leagues…" />;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[280px_1fr]">
      <aside className="space-y-3">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search leagues…"
          className="w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none focus:border-amber-400"
        />
        <div className="max-h-[75vh] space-y-3 overflow-y-auto pr-1">
          {Object.entries(filtered).map(([region, lgs]) => (
            <div key={region}>
              <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-amber-300 font-mono">{region}</div>
              <div className="space-y-0.5">
                {lgs.map((lg) => (
                  <button
                    key={lg.slug}
                    onClick={() => loadLeague(lg)}
                    className={`${MENU_ITEM} w-full px-3 py-1.5 text-left text-sm ${
                      activeLeague?.slug === lg.slug ? MENU_ITEM_ON : ""
                    }`}
                  >
                    {lg.name}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </aside>
      <div id="league-fixtures" className="scroll-mt-24">
        {!activeLeague ? (
          <div className="bg-slate-900 rounded-lg p-10 text-center text-slate-400 font-mono">
            Select a league to load fixtures & results.
          </div>
        ) : loadingFx || !loaded ? (
          <LoadingGrid label={`Loading ${activeLeague.name}…`} />
        ) : upcoming.length === 0 && results.length === 0 ? (
          <div className="bg-slate-900 rounded-lg p-8 text-center">
            <div className="text-2xl mb-3">📅</div>
            <div className="text-sm font-bold text-slate-300 mb-2">{activeLeague.name}</div>
            <p className="text-xs text-slate-400 font-mono max-w-xs mx-auto">
              No matches found in the current window.<br />
              This league may be in pre-season, off-season, or between matchdays.<br />
              <span className="text-slate-500">Fixtures are checked 14 days ahead.</span>
            </p>
          </div>
        ) : (
          <div className="space-y-8">
            {upcoming.length > 0 && (
              <div>
                <div className="mb-3 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
                  <h2 className="text-sm font-bold text-white">Upcoming — {activeLeague.name} ({upcoming.length})</h2>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {upcoming.map((fx, i) => (
                  <FixtureCard key={fx.id} fx={fx} onSelect={onSelect} accentIndex={i} />
                ))}
                </div>
              </div>
            )}

            {results.length > 0 && (
              <div>
                <div className="mb-3 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
                  <h2 className="text-sm font-bold text-white">Recent Results — {activeLeague.name} ({results.length})</h2>
                </div>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  {results.map((fx, i) => (
                    <FixtureCard key={`res-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
                  ))}
                </div>
                <p className="mt-3 text-center text-xs text-slate-500 font-mono">
                  Tap any finished match → Oracle + Post-Match Verification
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// --------------- STANDINGS ---------------
interface StandingsEntry {
  rank: number;
  team: string;
  teamLogo: string | null;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
  form: string;
}

// Hoisted out of StandingsView so it isn't re-created on every render
function StandingsTable({ entries, activeName }: { entries: StandingsEntry[]; activeName: string }) {
  return (
    <div className="overflow-x-auto rounded-lg bg-slate-900">
      <div className="px-3 py-2 bg-slate-800 border-b border-slate-700 flex items-center gap-2">
        <span className="text-xs font-bold text-amber-300 font-mono">{activeName}</span>
        <span className="text-[10px] text-slate-500 font-mono">— {entries.length} teams</span>
      </div>
      <table className="w-full min-w-[560px] text-left text-sm font-mono">
        <thead className="bg-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
          <tr>
            <th className="px-3 py-2 w-8">#</th>
            <th className="px-3 py-2">Team</th>
            <th className="px-3 py-2 text-center">P</th>
            <th className="px-3 py-2 text-center">W</th>
            <th className="px-3 py-2 text-center">D</th>
            <th className="px-3 py-2 text-center">L</th>
            <th className="px-3 py-2 text-center hidden sm:table-cell">GF</th>
            <th className="px-3 py-2 text-center hidden sm:table-cell">GA</th>
            <th className="px-3 py-2 text-center">GD</th>
            <th className="px-3 py-2 text-center font-bold">Pts</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-700">
          {entries.map((e, i) => (
            <tr
              key={i}
              className={[
                i < 4  ? "border-l-2 border-l-emerald-500 bg-emerald-500/[0.03]" : "",
                i >= entries.length - 3 ? "border-l-2 border-l-rose-500 bg-rose-500/[0.03]" : "",
                i >= 4 && i < entries.length - 3 ? "hover:bg-slate-800" : "",
              ].join(" ")}
            >
              <td className="px-3 py-1.5 text-slate-400 text-xs">{e.rank}</td>
              <td className="px-3 py-1.5">
                <div className="flex items-center gap-2">
                  {e.teamLogo && (
                    <Image src={e.teamLogo} alt={e.team} width={18} height={18} className="object-contain shrink-0" unoptimized />
                  )}
                  <span className="text-slate-100 font-medium truncate max-w-[120px] sm:max-w-none">{e.team}</span>
                </div>
              </td>
              <td className="px-3 py-1.5 text-center text-slate-300">{e.played}</td>
              <td className="px-3 py-1.5 text-center text-emerald-300">{e.won}</td>
              <td className="px-3 py-1.5 text-center text-slate-400">{e.drawn}</td>
              <td className="px-3 py-1.5 text-center text-rose-400">{e.lost}</td>
              <td className="px-3 py-1.5 text-center text-slate-300 hidden sm:table-cell">{e.goalsFor}</td>
              <td className="px-3 py-1.5 text-center text-slate-300 hidden sm:table-cell">{e.goalsAgainst}</td>
              <td className="px-3 py-1.5 text-center text-slate-300">
                {e.goalDifference > 0 ? `+${e.goalDifference}` : e.goalDifference}
              </td>
              <td className="px-3 py-1.5 text-center font-extrabold text-amber-300">{e.points}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="px-3 py-2 bg-slate-800 border-t border-slate-700 flex gap-4 text-[10px] font-mono">
        <span className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-full bg-emerald-500" /> Champions / UCL spots</span>
        <span className="flex items-center gap-1.5"><span className="inline-block w-2 h-2 rounded-full bg-rose-500" /> Relegation zone</span>
      </div>
    </div>
  );
}

function StandingsView() {
  const [activeSlug, setActiveSlug]   = useState("eng.1");
  const [activeName, setActiveName]   = useState("Premier League");
  const [entries, setEntries]         = useState<StandingsEntry[]>([]);
  const [standingsMeta, setMeta]      = useState<{ knockoutFormat?: boolean; message?: string } | null>(null);
  const [loading, setLoading]         = useState(true);
  const [search, setSearch]           = useState("");
  const [allLeagues, setAllLeagues]   = useState<Record<string, LeagueDef[]>>({});

  useEffect(() => {
    fetch("/api/leagues")
      .then((r) => r.json())
      .then((d: { byRegion: Record<string, LeagueDef[]> }) => setAllLeagues(d.byRegion ?? {}))
      .catch(() => {});
  }, []);

  // Fetch-only helper: all state updates happen asynchronously in the promise chain.
  const fetchStandings = useCallback((slug: string) => {
    fetch(`/api/standings?league=${slug}`)
      .then((r) => r.json())
      .then((d: { entries: StandingsEntry[]; knockoutFormat?: boolean; message?: string }) => {
        setEntries(d.entries ?? []);
        if (d.knockoutFormat || d.message) setMeta({ knockoutFormat: d.knockoutFormat, message: d.message });
      })
      .catch(() => { setEntries([]); })
      .finally(() => setLoading(false));
  }, []);

  const loadStandings = useCallback((slug: string, name: string) => {
    setActiveSlug(slug);
    setActiveName(name);
    setLoading(true);
    setMeta(null);
    fetchStandings(slug);
  }, [fetchStandings]);

  // Initial load — defaults (eng.1 / loading=true) are already set in state.
  useEffect(() => { fetchStandings("eng.1"); }, [fetchStandings]);

  // Filter leagues by search
  const filteredLeagues = useMemo(() => {
    if (!search.trim()) return allLeagues;
    const q = search.toLowerCase();
    const out: Record<string, LeagueDef[]> = {};
    for (const [region, lgs] of Object.entries(allLeagues)) {
      const m = lgs.filter((l) => l.name.toLowerCase().includes(q) || region.toLowerCase().includes(q));
      if (m.length) out[region] = m;
    }
    return out;
  }, [allLeagues, search]);

  // Quick-access popular leagues
  const QUICK = [
    { slug: "eng.1", name: "PL" }, { slug: "esp.1", name: "LaLiga" },
    { slug: "ger.1", name: "Bundesliga" }, { slug: "ita.1", name: "Serie A" },
    { slug: "fra.1", name: "Ligue 1" }, { slug: "ned.1", name: "Eredivisie" },
    { slug: "por.1", name: "Primeira Liga" }, { slug: "bra.1", name: "Brasileirão" },
    { slug: "arg.1", name: "Liga Pro" }, { slug: "mex.1", name: "Liga MX" },
    { slug: "usa.1", name: "MLS" }, { slug: "ksa.1", name: "Saudi PL" },
    { slug: "jpn.1", name: "J1 League" }, { slug: "sco.1", name: "SPL" },
    { slug: "bel.1", name: "Pro League" }, { slug: "tur.1", name: "Süper Lig" },
    { slug: "chn.1", name: "CSL" }, { slug: "kor.1", name: "K League" },
    { slug: "aus.1", name: "A-League" }, { slug: "rsa.1", name: "PSL" },
    { slug: "egy.1", name: "Egypt PL" }, { slug: "col.1", name: "Colombia" },
    { slug: "chi.1", name: "Chile" }, { slug: "per.1", name: "Peru" },
    { slug: "uae.1", name: "UAE" }, { slug: "qat.1", name: "Qatar" },
    { slug: "uefa.champions", name: "UCL" }, { slug: "uefa.europa", name: "UEL" },
    { slug: "conmebol.libertadores", name: "Libertadores" },
    { slug: "eng.2", name: "Championship" },
  ];

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Standings</h2>
        <p className="text-xs text-slate-400 mt-0.5">243 leagues, cups & tournaments worldwide</p>
      </div>

      {/* Quick-access chips */}
      <div className="flex flex-wrap gap-1.5">
        {QUICK.map((lg) => (
          <button
            key={lg.slug}
            onClick={() => loadStandings(lg.slug, lg.name)}
            className={`${CHIP} px-2.5 py-1 text-[11px] font-semibold ${
              activeSlug === lg.slug ? CHIP_ON_AMBER : CHIP_OFF
            }`}
          >
            {lg.name}
          </button>
        ))}
      </div>

      {/* Full league browser + standings panel */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_1fr]">
        {/* Left: searchable league list */}
        <aside className="space-y-2">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search 243 leagues & cups…"
            className="w-full rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 outline-none focus:border-amber-400"
          />
          <div className="max-h-[65vh] overflow-y-auto space-y-2 pr-1 scrollbar-none">
            {Object.entries(filteredLeagues).map(([region, lgs]) => (
              <div key={region}>
                <div className="mb-1 text-[10px] font-bold uppercase tracking-wider text-amber-300 font-mono px-1">{region}</div>
                <div className="space-y-px">
                  {lgs.map((lg) => (
                    <button
                      key={lg.slug}
                      onClick={() => loadStandings(lg.slug, lg.name)}
                      className={`${MENU_ITEM} flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs ${
                        activeSlug === lg.slug ? MENU_ITEM_ON : ""
                      }`}
                    >
                      <span className="truncate">{lg.name}</span>
                      <span className={`text-[9px] font-mono shrink-0 ${
                        lg.tier === 1 ? "text-amber-400" : lg.tier === 2 ? "text-slate-400" : "text-slate-600"
                      }`}>
                        {lg.tier === 1 ? "★" : lg.tier === 2 ? "◆" : "·"}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {Object.keys(filteredLeagues).length === 0 && (
              <div className="text-center text-slate-500 text-sm py-6 font-mono">No leagues found</div>
            )}
          </div>
        </aside>

        {/* Right: standings table */}
        <div>
          {loading ? (
            <LoadingGrid label={`Loading ${activeName} standings…`} />
          ) : entries.length === 0 ? (
            <div className="bg-slate-900 rounded-lg p-8 text-center">
              <div className="text-2xl mb-3">{standingsMeta?.knockoutFormat ? "🏆" : "📊"}</div>
              <div className="text-base font-bold text-slate-300 mb-2">{activeName}</div>
              {standingsMeta?.message ? (
                <p className="text-sm text-slate-400 font-mono max-w-md mx-auto">{standingsMeta.message}</p>
              ) : (
                <p className="text-sm text-slate-400 font-mono">
                  No standings data available. The season may not have started yet.
                  <br className="hidden sm:block" />
                  <span className="text-slate-500">Check the Fixtures tab for upcoming matches.</span>
                </p>
              )}
              <div className="mt-4 flex gap-2 justify-center">
                <button
                  onClick={() => { window.dispatchEvent(new CustomEvent("gigi-tab", { detail: "fixtures" })); }}
                  className={`${OUTLINE_AMBER} px-4 py-2 text-xs`}
                >
                  View Fixtures →
                </button>
              </div>
            </div>
          ) : (
            <StandingsTable entries={entries} activeName={activeName} />
          )}
        </div>
      </div>
    </div>
  );
}

// --------------- MANUAL ORACLE ---------------
function ManualOracle() {
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FixtureLite[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchStatus, setSearchStatus] = useState<{
    availability: "available" | "degraded" | "unavailable" | "error";
    cached: boolean;
    stale: boolean;
    successfulRequests: number;
    failedRequests: number;
  } | null>(null);
  const [selectedFx, setSelectedFx] = useState<FixtureLite | null>(null);

  useEffect(() => {
    // All state updates happen inside the debounce callback / promise chain.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (query.length < 2) {
        setSearchResults([]);
        setSearchStatus(null);
        setSearching(false);
        return;
      }
      setSearching(true);
      setSearchResults([]);
      setSearchStatus(null);
      fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then(async (r) => {
          const data = await r.json() as {
            results?: FixtureLite[];
            availability?: "available" | "degraded" | "unavailable";
            cached?: boolean;
            stale?: boolean;
            successfulRequests?: number;
            failedRequests?: number;
          };
          if (!r.ok) throw new Error(`Search HTTP ${r.status}`);
          return data;
        })
        .then((data) => {
          setSearchResults(data.results ?? []);
          setSearchStatus({
            availability: data.availability ?? "unavailable",
            cached: data.cached ?? false,
            stale: data.stale ?? false,
            successfulRequests: data.successfulRequests ?? 0,
            failedRequests: data.failedRequests ?? 0,
          });
        })
        .catch((error: unknown) => {
          if (error instanceof DOMException && error.name === "AbortError") return;
          setSearchResults([]);
          setSearchStatus({ availability: "error", cached: false, stale: false, successfulRequests: 0, failedRequests: 0 });
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, query.length < 2 ? 0 : 400);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  return (
    <div className="space-y-4">
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Oracle Search</h2>
        <p className="text-xs text-slate-400 mt-1">Search for any team, league, or match to run the oracle</p>
      </div>

      <div className="relative">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search team, league or match... (e.g. Arsenal, World Cup, Barcelona)"
          className="w-full rounded-lg border border-slate-700 bg-slate-900 px-4 py-3 text-sm text-slate-100 outline-none focus:border-amber-400 font-mono"
        />
        {searching && (
          <div className="absolute right-3 top-3 text-xs text-amber-300 font-mono animate-pulse">Searching...</div>
        )}
      </div>

      {searchResults.length > 0 && !selectedFx && (
        <div className="bg-slate-800 border border-slate-700 rounded-2xl overflow-hidden p-1.5 space-y-0.5">
          {searchResults.map((fx) => {
            const homeScore = parseNonNegativeIntegerScore(fx.home.score);
            const awayScore = parseNonNegativeIntegerScore(fx.away.score);
            return (
            <button
              key={`${fx.leagueSlug}-${fx.id}`}
              onClick={() => setSelectedFx(fx)}
              className={`${MENU_ITEM} flex w-full items-center gap-3 px-4 py-3 text-left`}
            >
              {fx.home.logo && <Image src={fx.home.logo} alt="" width={20} height={20} className="object-contain" unoptimized />}
              <div className="flex-1 min-w-0">
                <div className="text-sm text-white font-medium truncate">{fx.home.name} vs {fx.away.name}</div>
                <div className="text-[10px] text-slate-400 font-mono">{fx.leagueName} | {formatUtcDate(fx.date)}</div>
              </div>
              {fx.state === "post" && homeScore !== null && awayScore !== null && (
                <span className="text-sm font-mono font-bold text-amber-300">{homeScore}-{awayScore}</span>
              )}
              <span className={`text-[10px] font-mono ${fx.state === "in" ? "text-rose-300" : fx.state === "pre" ? "text-emerald-300" : "text-slate-400"}`}>
                {fx.state === "in" ? "LIVE" : fx.state === "pre" ? "Upcoming" : "FT"}
              </span>
            </button>
            );
          })}
        </div>
      )}

      {query.length >= 2 && !searching && searchResults.length > 0 && searchStatus?.availability === "degraded" && (
        <div role="status" className="rounded-lg border border-amber-400/25 bg-amber-400/10 p-3 text-xs text-amber-100">
          Fixture search is partial{searchStatus.stale ? " and uses a stale cached snapshot" : ""}; some scoreboard date windows could not be checked
          {searchStatus.failedRequests > 0 ? ` (${searchStatus.failedRequests} failed)` : ""}. Results may be incomplete.
        </div>
      )}

      {query.length >= 2 && searchResults.length === 0 && !searching && (
        <div role="status" className={`rounded-lg p-6 text-center text-sm font-mono ${
          searchStatus?.availability === "unavailable" || searchStatus?.availability === "error"
            ? "border border-rose-400/25 bg-rose-400/10 text-rose-200"
            : searchStatus?.availability === "degraded"
              ? "border border-amber-400/25 bg-amber-400/10 text-amber-100"
              : "bg-slate-900 text-slate-400"
        }`}>
          {searchStatus?.availability === "unavailable"
            ? "Fixture search is temporarily unavailable. Please try again shortly."
            : searchStatus?.availability === "error"
              ? "Search request failed. Please retry."
              : searchStatus?.availability === "degraded"
                ? `Some scoreboard date windows could not be checked${searchStatus.stale ? " and only a stale cache is available" : ""}; no match was returned, so results may be incomplete.`
                : `No matches found for “${query}”.`}
          {searchStatus?.cached && <span className="ml-2 text-[10px] opacity-70">cached scan</span>}
        </div>
      )}

      {selectedFx && (
        <MatchDetail fixture={selectedFx} onClose={() => setSelectedFx(null)} />
      )}
    </div>
  );
}

// --------------- POST-MATCH VERIFICATION PAGE ---------------
interface VerifiedMatch {
  fixture: FixtureLite;
  hitCount: number;
  evaluatedCount: number;
  top10: Array<{
    name: string;
    selection: string;
    hitRate: number;
    outcome: string;
    reason?: string;
  }>;
}

function VerifiedPage() {
  const [matches, setMatches] = useState<VerifiedMatch[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/verify")
      .then((r) => r.json())
      .then((d: { verified: VerifiedMatch[] }) => setMatches(d.verified ?? []))
      .catch(() => setMatches([]))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <LoadingGrid label="Running post-match verification on recent finished matches…" />;

  if (matches.length === 0) {
    return (
      <div className="bg-slate-900 rounded-lg p-10 text-center">
        <div className="text-lg font-bold text-slate-300 mb-2">No finished matches to verify</div>
        <p className="text-sm text-slate-400 font-mono">Check back after matches have been completed today.</p>
      </div>
    );
  }

  const totalHits = matches.reduce((s, m) => s + m.hitCount, 0);
  const totalEval = matches.reduce((s, m) => s + m.evaluatedCount, 0);

  return (
    <div className="space-y-8">
      <div className="bg-slate-900 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-extrabold text-emerald-300 font-mono flex items-center gap-2">
              POST-MATCH AUTOMATIC VERIFICATION
            </h2>
            <p className="text-xs text-slate-400 font-mono mt-1">
              Oracle predictions verified against real ESPN boxscore data (shots, SOT, corners, cards, offsides, saves)
            </p>
          </div>
          <div className="bg-slate-800 rounded-lg px-5 py-3 text-center border border-emerald-500/30">
            <div className="text-3xl font-extrabold font-mono text-emerald-300">
              {totalHits}/{totalEval}
            </div>
            <div className="text-[10px] text-emerald-200 font-bold uppercase">
              OVERALL HIT RATE ({totalEval > 0 ? ((totalHits / totalEval) * 100).toFixed(0) : 0}%)
            </div>
          </div>
        </div>
      </div>

      {matches.map((vm) => {
        const pct = vm.evaluatedCount > 0 ? ((vm.hitCount / vm.evaluatedCount) * 100).toFixed(0) : "—";
        const perfect = vm.hitCount === vm.evaluatedCount && vm.evaluatedCount > 0;
        const homeScore = parseNonNegativeIntegerScore(vm.fixture.home.score);
        const awayScore = parseNonNegativeIntegerScore(vm.fixture.away.score);
        const scoreLabel = vm.fixture.state === "post" && homeScore !== null && awayScore !== null
          ? `${homeScore} - ${awayScore}`
          : "Score unavailable";
        return (
          <div key={vm.fixture.id} className="bg-slate-900 rounded-lg p-4">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3 pb-3 border-b border-slate-700">
              <div className="flex flex-wrap items-center gap-3 min-w-0">
                {vm.fixture.home.logo && (
                  <Image src={vm.fixture.home.logo} alt={vm.fixture.home.shortName} width={24} height={24} className="object-contain" unoptimized />
                )}
                <span className="font-bold text-white min-w-0 truncate">{vm.fixture.home.name}</span>
                <span className="font-mono text-xl font-extrabold text-amber-300">
                  {scoreLabel}
                </span>
                <span className="font-bold text-white min-w-0 truncate">{vm.fixture.away.name}</span>
                {vm.fixture.away.logo && (
                  <Image src={vm.fixture.away.logo} alt={vm.fixture.away.shortName} width={24} height={24} className="object-contain" unoptimized />
                )}
                <span className="text-xs text-slate-400 font-mono">{vm.fixture.leagueName}</span>
              </div>
              <div className={`rounded-lg px-3 py-1.5 font-mono text-center border ${
                perfect ? "bg-emerald-500/20 border-emerald-500/40 text-emerald-300" : "bg-amber-500/20 border-amber-500/40 text-amber-300"
              }`}>
                <div className="text-lg font-extrabold">{vm.hitCount}/{vm.evaluatedCount}</div>
                <div className="text-[9px] font-bold uppercase">{pct}% HIT</div>
              </div>
            </div>

            <div className="space-y-1.5">
              {vm.top10.map((pick, i) => {
                const badgeColor =
                  pick.outcome === "HIT" ? "text-emerald-300" :
                  pick.outcome === "MISS" ? "text-rose-300" : "text-slate-400";
                return (
                  <div key={i} className="flex items-center gap-3 rounded-md bg-slate-800 px-3 py-2">
                    <span className="text-xs font-mono text-slate-500 w-5">{i + 1}.</span>
                    <span className={`text-sm ${badgeColor}`}>{pick.outcome}</span>
                    <span className="text-sm text-white font-medium flex-1 min-w-0 truncate">{pick.name}</span>
                    <span className="text-xs font-mono bg-emerald-500/10 text-emerald-300 px-2 py-0.5 rounded border border-emerald-500/20">
                      {pick.selection}
                    </span>
                    <span className="text-xs font-mono text-slate-400">{(pick.hitRate * 100).toFixed(1)}%</span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// --------------- RESULTS PAGE ---------------
function ResultsPage({ onSelect }: { onSelect: (fx: FixtureLite) => void }) {
  const [results, setResults] = useState<FixtureLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);

  // Fetch-only helper: all state updates happen asynchronously in the promise chain.
  const fetchResults = useCallback((slug: string | null) => {
    const url = slug ? `/api/results?league=${slug}` : "/api/results";
    fetch(url)
      .then((r) => r.json())
      .then((d: { results: FixtureLite[] }) => setResults(d.results ?? []))
      .catch(() => setResults([]))
      .finally(() => setLoading(false));
  }, []);

  const loadResults = useCallback((slug: string | null) => {
    setActiveSlug(slug);
    setLoading(true);
    fetchResults(slug);
  }, [fetchResults]);

  // Initial load — defaults (slug=null / loading=true) are already set in state.
  useEffect(() => { fetchResults(null); }, [fetchResults]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-1.5">
        <button
          onClick={() => loadResults(null)}
          className={`${CHIP} px-3 py-1 text-xs font-semibold ${
            activeSlug === null ? CHIP_ON_AMBER : CHIP_OFF
          }`}
        >
          All Leagues
        </button>
        {TOP_LEAGUE_PILLS.map((lg) => (
          <button
            key={lg.slug}
            onClick={() => loadResults(lg.slug)}
            className={`${CHIP} px-2.5 py-1 text-xs font-semibold ${
              activeSlug === lg.slug ? CHIP_ON_AMBER : CHIP_OFF
            }`}
          >
            <LeagueCrest src={lg.logo} name={lg.name} size={14} />
            {lg.name}
          </button>
        ))}
      </div>

      {loading ? (
        <LoadingGrid label="Loading recent results…" />
      ) : results.length === 0 ? (
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-lg font-bold text-slate-300 mb-2">No recent results found</div>
          <p className="text-sm text-slate-400 font-mono">Try a different league or check back later.</p>
        </div>
      ) : (
        <div>
          <div className="mb-3 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h2 className="text-sm font-bold text-white">Recent Results — {results.length} matches</h2>
          </div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {results.map((fx, i) => (
              <FixtureCard key={`res-${fx.leagueSlug}-${fx.id}`} fx={fx} onSelect={onSelect} accentIndex={i} />
            ))}
          </div>
          <p className="mt-4 text-center text-xs text-slate-500 font-mono">
            Tap any finished match → Deep Statistical Oracle + Post-Match Verification
          </p>
        </div>
      )}
    </div>
  );
}

// --------------- VALUE BETS PAGE ---------------
interface ValueBet {
  id: number; match: string; league: string; matchDate: string;
  marketName: string; selection: string; oracleProb: number;
  bookOdds: number; bookProvider: string; valueEdge: number; stake: number;
  potentialReturn: number; outcome: string; actualReturn: number | null; pnl: number | null;
  cashflowAudited: boolean;
}
interface ValueBetStats {
  total: number; withheld: number; unauditedSettlements: number; auditedSettled: number;
  won: number; lost: number; void: number; pending: number; settled: number;
  winRate: number; roi: number | null; totalStaked: number; totalReturns: number;
  totalPnl: number | null; avgEdge: number;
}

function ValueBetsPage() {
  const [bets, setBets]           = useState<ValueBet[]>([]);
  const [stats, setStats]         = useState<ValueBetStats | null>(null);
  const [loading, setLoading]     = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ settled: number; won: number; lost: number; totalPnl: number } | null>(null);

  // Fetch-only: all state updates happen asynchronously in the promise chain
  // (initial `loading` already defaults to true).
  const load = useCallback(() => {
    fetch("/api/value-bets").then((r) => {
      if (r.status === 401) {
        setAuthRequired(true);
        setBets([]);
        setStats(null);
        throw new Error("Authorization required");
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((d: { bets: ValueBet[]; stats: ValueBetStats }) => {
      setBets(d.bets ?? []); setStats(d.stats ?? null);
    }).catch(() => {}).finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  async function verify() {
    setVerifying(true);
    try {
      const res = await fetch("/api/value-bets/verify", { method: "POST" });
      if (res.status === 401) { setAuthRequired(true); return; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { settled: number; won: number; lost: number; totalPnl: number };
      setVerifyResult(d);
      setLoading(true);
      load();
    } catch {
      setVerifyResult(null);
    } finally {
      setVerifying(false);
    }
  }

  if (loading) return <LoadingGrid label="Loading value bet tracker…" />;
  if (authRequired) return <AuthRequiredNotice onRetry={() => { setLoading(true); setAuthRequired(false); load(); }} />;

  return (
    <div className="space-y-6">
      <div className="bg-slate-900 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-white">💰 Value Bet Tracker</h2>
          <p className="text-xs text-slate-400 mt-1">Post-match P&L verification — oracle edge vs real outcomes</p>
        </div>
        <button onClick={verify} disabled={verifying}
          className={`${ACTION_EMERALD} px-4 py-2 text-sm`}>
          {verifying ? "Verifying…" : "▶ Verify Pending"}
        </button>
      </div>

      {verifyResult && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-3 flex flex-wrap gap-4 text-sm font-mono">
          <span className="text-emerald-300">Settled: <strong>{verifyResult.settled}</strong></span>
          <span className="text-emerald-300">Won: <strong>{verifyResult.won}</strong></span>
          <span className="text-rose-300">Lost: <strong>{verifyResult.lost}</strong></span>
          <span className={(verifyResult.totalPnl ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}>
            P&L: <strong>{(verifyResult.totalPnl ?? 0) >= 0 ? "+" : ""}{(verifyResult.totalPnl ?? 0).toFixed(2)}</strong>
          </span>
        </div>
      )}

      {stats && stats.total > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {[
            { label: "Total Bets",  val: String(stats.total),          color: "text-white" },
            { label: "Won",         val: String(stats.won),            color: "text-emerald-300" },
            { label: "Lost",        val: String(stats.lost),           color: "text-rose-300" },
            { label: "Pending",     val: String(stats.pending),        color: "text-amber-300" },
            { label: "Win Rate",    val: `${stats.winRate.toFixed(0)}%`, color: stats.winRate >= 55 ? "text-emerald-300" : "text-amber-300" },
            { label: "ROI",         val: stats.roi === null ? "—" : `${stats.roi >= 0 ? "+" : ""}${stats.roi.toFixed(1)}%`, color: stats.roi === null ? "text-slate-400" : stats.roi >= 0 ? "text-emerald-300" : "text-rose-300" },
            { label: "Avg Edge",    val: `+${stats.avgEdge.toFixed(1)}%`, color: "text-cyan-300" },
          ].map((c) => (
            <div key={c.label} className="bg-slate-900 rounded-lg p-3 text-center border border-slate-700">
              <div className={`text-xl font-extrabold font-mono ${c.color}`}>{c.val}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">{c.label}</div>
            </div>
          ))}
        </div>
      )}

      {stats && (stats.withheld > 0 || stats.unauditedSettlements > 0 || stats.void > 0) && (
        <p className="text-xs text-slate-500">
          {stats.withheld > 0 ? `${stats.withheld} rows withheld for missing or unsupported named-book provenance. ` : ""}
          {stats.unauditedSettlements > 0 ? `${stats.unauditedSettlements} settled rows lack audited cashflows and are excluded from P&L/ROI. ` : ""}
          {stats.void > 0 ? `${stats.void} voids refund stake and carry zero P&L.` : ""}
        </p>
      )}

      {bets.length === 0 ? (
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-2xl mb-3">💰</div>
          <div className="text-base font-bold text-slate-300 mb-2">
            {(stats?.withheld ?? 0) > 0 ? "No reportable value bets to show" : "No value bets tracked yet"}
          </div>
          <p className="text-xs text-slate-400 font-mono max-w-sm mx-auto">
            {(stats?.withheld ?? 0) > 0
              ? "Stored rows without trusted named-book provenance or with unsupported markets are withheld from this report."
              : "Value bets are automatically logged when you view a match in the Oracle and value bets are found. They’re verified automatically after each match finishes."}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex justify-between items-center">
            <h3 className="text-sm font-bold text-white">{bets.length} tracked bets</h3>
            <div className="flex gap-3 text-xs font-mono">
              <span className="text-slate-400">Staked: <strong className="text-white">{(stats?.auditedSettled ?? 0) > 0 ? `$${stats!.totalStaked.toFixed(0)}` : "—"}</strong></span>
              <span className="text-slate-400">Returns: <strong className="text-emerald-300">{(stats?.auditedSettled ?? 0) > 0 ? `$${stats!.totalReturns.toFixed(0)}` : "—"}</strong></span>
              <span className="text-slate-400">P&amp;L: <strong className={stats?.totalPnl == null ? "text-slate-400" : stats.totalPnl >= 0 ? "text-emerald-300" : "text-rose-300"}>{stats?.totalPnl == null ? "—" : `${stats.totalPnl >= 0 ? "+" : ""}$${stats.totalPnl.toFixed(2)}`}</strong></span>
            </div>
          </div>
          <div className="bg-slate-900 rounded-lg overflow-x-auto">
            <table className="w-full min-w-[640px] text-xs">
              <thead className="bg-slate-800 text-[10px] uppercase text-slate-400 border-b border-slate-700">
                <tr>
                  <th className="px-3 py-2 text-left">Match</th>
                  <th className="px-3 py-2 text-left">Market</th>
                  <th className="px-3 py-2 text-center">Edge</th>
                  <th className="px-3 py-2 text-center">Odds / Book</th>
                  <th className="px-3 py-2 text-center">Stake</th>
                  <th className="px-3 py-2 text-center">Outcome</th>
                  <th className="px-3 py-2 text-right">P&L</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700">
                {bets.map((b) => (
                  <tr key={b.id} className="hover:bg-slate-800">
                    <td className="px-3 py-2">
                      <div className="text-slate-200 font-medium truncate max-w-[140px]">{b.match}</div>
                      <div className="text-[10px] text-slate-500 font-mono">{b.matchDate}</div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="text-slate-300 truncate max-w-[120px]">{b.marketName}</div>
                      <div className="text-[10px] text-amber-300 font-mono">{b.selection}</div>
                    </td>
                    <td className="px-3 py-2 text-center font-mono text-emerald-300 font-bold">+{(b.valueEdge*100).toFixed(1)}%</td>
                    <td className="px-3 py-2 text-center">
                      <div className="font-mono text-white">{b.bookOdds.toFixed(2)}</div>
                      <div className="text-[10px] text-slate-500">{b.bookProvider}</div>
                    </td>
                    <td className="px-3 py-2 text-center font-mono text-slate-300">${b.stake}</td>
                    <td className="px-3 py-2 text-center">
                      <span className={`rounded px-2 py-0.5 text-[10px] font-bold font-mono ${
                        b.outcome === "won"     ? "bg-emerald-500/20 text-emerald-300" :
                        b.outcome === "lost"    ? "bg-rose-500/20 text-rose-300" :
                        b.outcome === "void"    ? "bg-slate-600/40 text-slate-400" :
                                                  "bg-amber-500/20 text-amber-300"
                      }`}>{b.outcome.toUpperCase()}</span>
                    </td>
                    <td className="px-3 py-2 text-right font-mono font-bold">
                      {b.cashflowAudited && b.pnl !== null ? (
                        <span className={b.pnl >= 0 ? "text-emerald-300" : "text-rose-300"}>
                          {b.pnl >= 0 ? "+" : ""}${b.pnl.toFixed(2)}
                        </span>
                      ) : (
                        <span
                          className="text-slate-500"
                          title={b.outcome === "pending" ? "Unsettled" : "Settlement cashflow not audited"}
                        >—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// --------------- BACKTEST DASHBOARD ---------------
interface BacktestTop1 { pick: string; selection: string; hitRate: number; outcome: string }
interface BacktestPickEntry { pick: string; selection: string; outcome: string }
interface BacktestMatch {
  match: string; league: string; score: string; date: string;
  top1: BacktestTop1;
  top3: BacktestPickEntry[]; top5: BacktestPickEntry[]; top10: BacktestPickEntry[];
  top1Hit: boolean;
  top3Hits: number; top3Total: number; top3Perfect: boolean;
  top5Hits: number; top5Total: number; top5Perfect: boolean;
  top10Hits: number; top10Total: number; top10Perfect: boolean;
  boxscoreAvailable: boolean; dataCompleteness: number;
}
interface BacktestAggregate {
  matchesAnalysed: number; daysWindow: number;
  top1:  { matchesWithPick: number; matchesEmpty: number; hits: number; hitRate: number; hitRatePct: string };
  top3:  { settled: number; perfectMatches: number; perfectRate: number; avgHits: number; totalHits: number; totalPicks: number };
  top5:  { settled: number; perfectMatches: number; perfectRate: number; avgHits: number; totalHits: number; totalPicks: number };
  top10: { settled: number; perfectMatches: number; perfectRate: number; avgHits: number; totalHits: number; totalPicks: number; overallAccuracy: number };
}

// Hoisted out of BacktestDashboard so they aren't re-created on every render
function AccuracyBadge({ pct, label }: { pct: number; label: string }) {
  const color = pct >= 0.90 ? "text-emerald-300 border-emerald-500/40 bg-emerald-500/10"
              : pct >= 0.75 ? "text-amber-300 border-amber-500/40 bg-amber-500/10"
              : "text-rose-300 border-rose-500/40 bg-rose-500/10";
  return (
    <div className={`rounded-lg border px-4 py-3 text-center ${color}`}>
      <div className="text-3xl font-extrabold font-mono">{(pct * 100).toFixed(1)}%</div>
      <div className="text-[10px] font-bold uppercase mt-0.5">{label}</div>
    </div>
  );
}

function OutcomePill({ outcome }: { outcome: string }) {
  if (outcome === "HIT")     return <span className="rounded bg-emerald-500/20 border border-emerald-500/40 px-2 py-0.5 text-[10px] font-bold text-emerald-300 font-mono">HIT</span>;
  if (outcome === "MISS")    return <span className="rounded bg-rose-500/20 border border-rose-500/40 px-2 py-0.5 text-[10px] font-bold text-rose-300 font-mono">MISS</span>;
  if (outcome === "EMPTY")   return <span className="rounded bg-slate-700/50 border border-slate-600/40 px-2 py-0.5 text-[10px] font-bold text-slate-400 font-mono">EMPTY</span>;
  return <span className="rounded bg-slate-700/50 border border-slate-600/40 px-2 py-0.5 text-[10px] font-bold text-slate-500 font-mono">—</span>;
}

function BacktestDashboard() {
  const [loading, setLoading]     = useState(false);
  const [ran, setRan]             = useState(false);
  const [aggregate, setAggregate] = useState<BacktestAggregate | null>(null);
  const [matches, setMatches]     = useState<BacktestMatch[]>([]);
  const [days, setDays]           = useState(7);
  const [limit, setLimit]         = useState(20);
  const [leagueFilter, setLeagueFilter] = useState("");
  const [expandedMatch, setExpandedMatch] = useState<string | null>(null);
  const [error, setError]         = useState<string | null>(null);

  const LEAGUES_QUICK = [
    { slug: "", name: "All Leagues" },
    { slug: "eng.1", name: "PL" }, { slug: "esp.1", name: "LaLiga" },
    { slug: "ger.1", name: "Bundesliga" }, { slug: "ita.1", name: "Serie A" },
    { slug: "fra.1", name: "Ligue 1" }, { slug: "ned.1", name: "Eredivisie" },
    { slug: "usa.1", name: "MLS" }, { slug: "bra.1", name: "Brasileirão" },
    { slug: "arg.1", name: "Liga Pro" }, { slug: "mex.1", name: "Liga MX" },
    { slug: "sco.1", name: "SPL" }, { slug: "tur.1", name: "Süper Lig" },
    { slug: "ksa.1", name: "Saudi PL" }, { slug: "bel.1", name: "Pro League" },
  ];

  async function runBacktest() {
    setLoading(true); setError(null);
    try {
      const params = new URLSearchParams({ days: String(days), limit: String(limit) });
      if (leagueFilter) params.set("league", leagueFilter);
      const res = await fetch(`/api/backtest-live?${params}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { aggregate: BacktestAggregate; matches: BacktestMatch[] };
      setAggregate(data.aggregate);
      setMatches(data.matches);
      setRan(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Backtest failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white flex items-center gap-2">
          <span className="text-amber-400">⚡</span> Live Backtest Engine
        </h2>
        <p className="text-xs text-slate-400 mt-1">
          Runs the oracle on real finished matches, evaluates every pick against actual ESPN boxscore data.
          This is the ground-truth accuracy measurement — no simulation, no invented data.
        </p>
      </div>

      {/* Controls */}
      <div className="bg-slate-900 rounded-lg p-4 space-y-4">
        <div className="flex flex-wrap gap-3 items-center">
          {/* Days */}
          <div>
            <div className="text-[10px] text-slate-400 font-mono mb-1">TIME WINDOW</div>
            <div className="flex gap-1">
              {[3, 7, 14, 30].map((d) => (
                <button key={d} onClick={() => setDays(d)}
                  className={`${CHIP} px-3 py-1.5 text-xs font-bold ${days === d ? CHIP_ON_AMBER : CHIP_OFF}`}>
                  {d}d
                </button>
              ))}
            </div>
          </div>
          {/* Matches limit */}
          <div>
            <div className="text-[10px] text-slate-400 font-mono mb-1">MAX MATCHES</div>
            <div className="flex gap-1">
              {[10, 20, 30, 50].map((l) => (
                <button key={l} onClick={() => setLimit(l)}
                  className={`${CHIP} px-3 py-1.5 text-xs font-bold ${limit === l ? CHIP_ON_AMBER : CHIP_OFF}`}>
                  {l}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* League filter */}
        <div>
          <div className="text-[10px] text-slate-400 font-mono mb-1">LEAGUE FILTER</div>
          <div className="flex flex-wrap gap-1.5">
            {LEAGUES_QUICK.map((l) => (
              <button key={l.slug} onClick={() => setLeagueFilter(l.slug)}
                className={`${CHIP} px-2.5 py-1 text-[11px] font-semibold ${leagueFilter === l.slug ? CHIP_ON_AMBER : CHIP_OFF}`}>
                {l.name}
              </button>
            ))}
          </div>
        </div>

        <button onClick={runBacktest} disabled={loading}
          className={`${ACTION_EMERALD} inline-flex items-center gap-2 px-6 py-3 text-sm`}>
          {loading ? (
            <><span className="animate-spin">⚡</span> Running Backtest…</>
          ) : (
            <><span>▶</span> Run Backtest</>
          )}
        </button>
        {error && <p className="text-rose-400 text-xs font-mono">Error: {error}</p>}
      </div>

      {/* Results */}
      {ran && aggregate && (
        <>
          {/* Summary cards */}
          <div className="bg-slate-900 rounded-lg p-4 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white">
                Results — {aggregate.matchesAnalysed} matches · last {aggregate.daysWindow} days
              </h3>
              <span className="text-[10px] text-slate-400 font-mono">
                {matches.filter((m) => m.boxscoreAvailable).length}/{aggregate.matchesAnalysed} with full boxscore
              </span>
            </div>

            {/* Tier accuracy grid */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <AccuracyBadge pct={aggregate.top1.hitRate}  label={`Top 1 (${aggregate.top1.hits}/${aggregate.top1.matchesWithPick})`} />
              <AccuracyBadge pct={aggregate.top3.totalPicks > 0 ? aggregate.top3.totalHits / aggregate.top3.totalPicks : 0}  label={`Top 3 Avg ${aggregate.top3.avgHits.toFixed(1)}/3`} />
              <AccuracyBadge pct={aggregate.top5.totalPicks > 0 ? aggregate.top5.totalHits / aggregate.top5.totalPicks : 0}  label={`Top 5 Avg ${aggregate.top5.avgHits.toFixed(1)}/5`} />
              <AccuracyBadge pct={aggregate.top10.overallAccuracy} label={`Top 10 Avg ${aggregate.top10.avgHits.toFixed(1)}/10`} />
            </div>

            {/* Perfect rates */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {[
                { label: "Top-3 Perfect (3/3)", rate: aggregate.top3.perfectRate,  n: aggregate.top3.perfectMatches,  total: aggregate.top3.settled },
                { label: "Top-5 Perfect (5/5)", rate: aggregate.top5.perfectRate,  n: aggregate.top5.perfectMatches,  total: aggregate.top5.settled },
                { label: "Top-10 Perfect (10/10)",rate: aggregate.top10.perfectRate, n: aggregate.top10.perfectMatches, total: aggregate.top10.settled },
              ].map((t) => (
                <div key={t.label} className="bg-slate-800 rounded-lg p-3 text-center border border-slate-700">
                  <div className={`text-2xl font-extrabold font-mono ${t.rate >= 0.5 ? "text-emerald-300" : t.rate >= 0.3 ? "text-amber-300" : "text-rose-300"}`}>
                    {(t.rate * 100).toFixed(0)}%
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">{t.label}</div>
                  <div className="text-[10px] text-slate-500 font-mono">{t.n}/{t.total} matches</div>
                </div>
              ))}
            </div>

            {/* Top-1 detail */}
            <div className="bg-emerald-500/5 border border-emerald-500/20 rounded-lg p-3">
              <div className="text-xs font-bold text-emerald-300 font-mono mb-2">TOP-1 BULLETPROOF GATE ANALYSIS</div>
              <div className="flex flex-wrap gap-4 text-xs font-mono">
                <span>Picks issued: <strong className="text-white">{aggregate.top1.matchesWithPick}</strong></span>
                <span>Empty (no safe pick): <strong className="text-amber-300">{aggregate.top1.matchesEmpty}</strong></span>
                <span>Hits: <strong className="text-emerald-300">{aggregate.top1.hits}</strong></span>
                <span>Misses: <strong className="text-rose-300">{aggregate.top1.matchesWithPick - aggregate.top1.hits}</strong></span>
                <span>Hit rate: <strong className={aggregate.top1.hitRate >= 0.90 ? "text-emerald-300" : "text-amber-300"}>{aggregate.top1.hitRatePct}</strong></span>
              </div>
              <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
                <div className={`h-full rounded-full ${aggregate.top1.hitRate >= 0.90 ? "bg-emerald-500" : aggregate.top1.hitRate >= 0.75 ? "bg-amber-500" : "bg-rose-500"}`}
                  style={{ width: `${aggregate.top1.hitRate * 100}%` }} />
              </div>
              {aggregate.top1.hitRate >= 0.90
                ? <p className="text-emerald-400 text-[10px] font-mono mt-1">✓ Target achieved — Top-1 hitting ≥90%</p>
                : aggregate.top1.hitRate >= 0.80
                ? <p className="text-amber-400 text-[10px] font-mono mt-1">⚠ Close — Top-1 needs more calibration to reach 90%+</p>
                : <p className="text-rose-400 text-[10px] font-mono mt-1">✗ Below target — Top-1 calibration needs improvement</p>
              }
            </div>
          </div>

          {/* Match-by-match breakdown */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-white">Match-by-Match Breakdown</h3>
              <span className="text-[10px] text-slate-500 font-mono">Click any match to expand picks</span>
            </div>

            {matches.map((m, idx) => {
              const isExpanded = expandedMatch === `${idx}`;
              const top1Color = m.top1.outcome === "HIT" ? "border-l-emerald-500"
                             : m.top1.outcome === "MISS" ? "border-l-rose-500"
                             : m.top1.outcome === "EMPTY" ? "border-l-slate-600"
                             : "border-l-amber-500";

              return (
                <div key={idx} className={`overflow-hidden rounded-2xl border border-slate-700 border-l-2 bg-slate-800 transition-all duration-200 hover:-translate-y-1 hover:shadow-2xl hover:shadow-slate-950/50 ${top1Color}`}>
                  <button
                    onClick={() => setExpandedMatch(isExpanded ? null : `${idx}`)}
                    className="block w-full cursor-pointer select-none p-3 text-left transition-all duration-200 hover:bg-slate-700 active:scale-[0.995]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3">
                        <div>
                          <div className="text-sm font-bold text-white">{m.match}</div>
                          <div className="text-[10px] text-slate-400 font-mono">{m.league} · {m.date} · {m.score}</div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        {/* Top-1 */}
                        <div className="text-center">
                          <div className="text-[10px] text-slate-500 font-mono">T1</div>
                          <OutcomePill outcome={m.top1.outcome} />
                        </div>
                        {/* Top-3 */}
                        <div className="text-center">
                          <div className="text-[10px] text-slate-500 font-mono">T3</div>
                          <span className={`text-xs font-bold font-mono ${m.top3Perfect ? "text-emerald-300" : m.top3Hits === m.top3Total && m.top3Total > 0 ? "text-emerald-300" : m.top3Hits > 0 ? "text-amber-300" : "text-rose-300"}`}>
                            {m.top3Hits}/{m.top3Total}
                          </span>
                        </div>
                        {/* Top-5 */}
                        <div className="text-center">
                          <div className="text-[10px] text-slate-500 font-mono">T5</div>
                          <span className={`text-xs font-bold font-mono ${m.top5Perfect ? "text-emerald-300" : m.top5Hits >= m.top5Total * 0.8 ? "text-amber-300" : "text-rose-300"}`}>
                            {m.top5Hits}/{m.top5Total}
                          </span>
                        </div>
                        {/* Top-10 */}
                        <div className="text-center">
                          <div className="text-[10px] text-slate-500 font-mono">T10</div>
                          <span className={`text-xs font-bold font-mono ${m.top10Perfect ? "text-emerald-300" : m.top10Hits >= m.top10Total * 0.8 ? "text-amber-300" : "text-rose-300"}`}>
                            {m.top10Hits}/{m.top10Total}
                          </span>
                        </div>
                        <span className={`text-[9px] font-mono ${m.boxscoreAvailable ? "text-emerald-500" : "text-slate-600"}`}>
                          {m.boxscoreAvailable ? "📊" : "—"}
                        </span>
                      </div>
                    </div>

                    {/* Top-1 pick preview */}
                    {m.top1.outcome !== "EMPTY" && (
                      <div className="mt-2 flex items-center gap-2">
                        <span className="text-[9px] text-slate-500 font-mono">TOP-1:</span>
                        <span className="text-[11px] text-white font-medium truncate">{m.top1.pick}</span>
                        <span className="text-[10px] text-amber-300 font-mono">{m.top1.selection}</span>
                        <span className="text-[10px] text-slate-400 font-mono">({(m.top1.hitRate * 100).toFixed(1)}%)</span>
                        <OutcomePill outcome={m.top1.outcome} />
                      </div>
                    )}
                    {m.top1.outcome === "EMPTY" && (
                      <div className="mt-1 text-[10px] text-slate-500 font-mono">
                        TOP-1: No pick issued — bulletproof gate found nothing safe enough
                      </div>
                    )}
                  </button>

                  {/* Expanded pick details */}
                  {isExpanded && (
                    <div className="border-t border-slate-700 p-3 space-y-3">
                      {[
                        { label: "TOP-1", picks: m.top1.outcome !== "EMPTY" ? [m.top1] : [], color: "emerald" },
                        { label: "TOP-3", picks: m.top3, color: "amber" },
                        { label: "TOP-5", picks: m.top5, color: "cyan" },
                        { label: "TOP-10", picks: m.top10, color: "slate" },
                      ].map(({ label, picks }) => (
                        <div key={label}>
                          <div className="text-[10px] text-slate-400 font-mono mb-1">{label}</div>
                          <div className="space-y-1">
                            {picks.length === 0
                              ? <div className="text-[10px] text-slate-600 font-mono italic">No pick issued</div>
                              : picks.map((p, pi) => (
                                <div key={pi} className="flex items-center gap-2 bg-slate-800 rounded px-2 py-1.5 text-xs">
                                  <span className="font-mono text-slate-500 w-4">{pi + 1}.</span>
                                  <span className="text-white flex-1 truncate">{p.pick}</span>
                                  <span className="text-amber-300 font-mono text-[10px]">{p.selection}</span>
                                  <OutcomePill outcome={p.outcome} />
                                </div>
                              ))
                            }
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {!ran && !loading && (
        <div className="bg-slate-900 rounded-lg p-12 text-center">
          <div className="text-4xl mb-4">⚡</div>
          <div className="text-lg font-bold text-slate-300 mb-2">Backtest Engine Ready</div>
          <p className="text-sm text-slate-400 font-mono max-w-md mx-auto">
            Configure the window and league above, then click Run Backtest.
            The engine will fetch real finished matches, run the oracle on each,
            and evaluate every pick against the actual ESPN boxscore data.
          </p>
          <p className="text-xs text-slate-500 font-mono mt-3">
            Tip: Start with 7 days, 20 matches to get results quickly (~30s).
          </p>
        </div>
      )}
    </div>
  );
}

// --------------- PERFORMANCE DASHBOARD ---------------
interface PerfData {
  totalMatches: number;
  totalPicks: number;
  totalHits: number;
  totalMisses: number;
  totalPending: number;
  totalVerified: number;
  overallAccuracy: number;
  perfectMatches: number;
  currentStreak: number;
  streakType: "W" | "L" | null;
  top1: { hits: number; total: number; accuracy: number };
  top3: { hits: number; total: number; accuracy: number };
  top10: { hits: number; total: number; accuracy: number };
  tierSweep?: { top1: number; top3: number; top5: number; top10: number; counts: { top1: number; top3: number; top5: number; top10: number } };
  bestMatch: { matchLabel: string; score: string | null; actualResultStatus: string; accuracy: number; hits: number; total: number } | null;
  leagueBreakdown: Array<{ league: string; hits: number; misses: number; matches: number; accuracy: number }>;
  // /api/performance returns per-type accumulator stats: { all, highHit, value }
  accumulatorPerformance: { all: AccaStats; highHit: AccaStats; value: AccaStats } | null;
  recentMatches: Array<{
    id: number;
    matchLabel: string;
    league: string;
    matchDate: string;
    homeScore: number | null;
    awayScore: number | null;
    actualResultStatus: string;
    actualResultSource: string | null;
    actualResultVerifiedAt: string | null;
    actualResultReason: string | null;
    hits: number;
    misses: number;
    pending: number;
    accuracy: number;
    totalPicks: number;
    top10Detail: Array<{ name: string; selection: string; outcome: string }>;
  }>;
}

function PerformanceDashboard() {
  const [data, setData]           = useState<PerfData | null>(null);
  const [loading, setLoading]     = useState(true);
  const [authRequired, setAuthRequired] = useState(false);
  const [accuracy, setAccuracy]   = useState<{ cumulative?: { accuracy: number; accuracyPct: string; matches: number; trend: string }; rolling7d?: { accuracyPct: string }; daily?: Array<{ date: string; accuracy: number; matches: number }> } | null>(null);
  const [calibData, setCalibData] = useState<{ families?: Array<{ family: string; observedPct: string; currentCoeff: number; suggestedCoeff: number; action: string; total: number }> } | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<"overview" | "accuracy" | "calibration">("overview");
  const [resolvingId, setResolvingId]   = useState<number | null>(null);

  const refreshPerformance = useCallback(() => {
    return fetch("/api/performance")
      .then((r) => {
        if (r.status === 401) {
          setAuthRequired(true);
          setData(null);
          return null;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<PerfData>;
      })
      .then((d) => {
        if (d) {
          setAuthRequired(false);
          setData(d);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshPerformance().finally(() => setLoading(false));
    fetch("/api/accuracy?days=30").then((r) => r.json()).then(setAccuracy).catch(() => {});
    fetch("/api/calibrate").then((r) => r.json()).then(setCalibData).catch(() => {});
  }, [refreshPerformance]);

  if (loading) return <LoadingGrid label="Loading performance records..." />;
  if (authRequired) return <AuthRequiredNotice onRetry={() => { setLoading(true); refreshPerformance().finally(() => setLoading(false)); }} />;

  if (!data || data.totalMatches === 0) {
    return (
      <div className="space-y-6">
        <div className="bg-slate-900 rounded-lg p-4">
          <h2 className="text-base font-bold text-white">ORACLE PERFORMANCE TRACKER</h2>
          <p className="text-xs text-slate-400 mt-1">Track record of every post-match verification</p>
        </div>
        <div className="bg-slate-900 rounded-lg p-10 text-center">
          <div className="text-lg font-bold text-slate-300 mb-2">No verified matches yet</div>
          <p className="text-sm text-slate-400 font-mono">
            Tap any finished match to run the oracle. Post-match verification results will appear here.
          </p>
        </div>
      </div>
    );
  }

  // Combined stats across all slip types (the API returns { all, highHit, value })
  const accaPerf = data.accumulatorPerformance?.all ?? null;

  return (
    <div className="space-y-6">
      <div className="bg-slate-900 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-white">ORACLE PERFORMANCE TRACKER</h2>
          <p className="text-xs text-slate-400 mt-1">
            Track record across {data.totalMatches} verified match{data.totalMatches > 1 ? "es" : ""}
            {accuracy?.cumulative && <span className="ml-2 text-emerald-400 font-mono">{accuracy.cumulative.trend}</span>}
          </p>
        </div>
        <div className="flex gap-1.5">
          {(["overview","accuracy","calibration"] as const).map((t) => (
            <button key={t} onClick={() => setActiveSubTab(t)}
              className={`${CHIP} px-3 py-1.5 text-xs font-bold capitalize ${activeSubTab===t ? CHIP_ON_AMBER : CHIP_OFF}`}>
              {t === "overview" ? "Overview" : t === "accuracy" ? "📈 Accuracy Trend" : "🔧 Calibration"}
            </button>
          ))}
        </div>
      </div>

      {activeSubTab === "accuracy" && accuracy && (
        <div className="space-y-4">
          {/* Accuracy summary cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="bg-slate-900 rounded-lg p-3 text-center border border-emerald-500/20">
              <div className={`text-2xl font-extrabold font-mono ${(accuracy.cumulative?.accuracy ?? 0) >= 0.90 ? "text-emerald-300" : (accuracy.cumulative?.accuracy ?? 0) >= 0.75 ? "text-amber-300" : "text-rose-300"}`}>
                {accuracy.cumulative?.accuracyPct ?? "—"}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">30-Day Accuracy</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-2xl font-extrabold font-mono text-cyan-300">{accuracy.rolling7d?.accuracyPct ?? "—"}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">Last 7 Days</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-2xl font-extrabold font-mono text-white">{accuracy.cumulative?.matches ?? 0}</div>
              <div className="text-[10px] text-slate-400 mt-0.5">Matches Logged</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className={`text-lg font-extrabold font-mono ${accuracy.cumulative?.trend?.includes("↑") ? "text-emerald-300" : accuracy.cumulative?.trend?.includes("↓") ? "text-rose-300" : "text-amber-300"}`}>
                {accuracy.cumulative?.trend ?? "—"}
              </div>
              <div className="text-[10px] text-slate-400 mt-0.5">Trend</div>
            </div>
          </div>
          {/* Daily bar chart (text-based) */}
          {accuracy.daily && accuracy.daily.length > 0 && (
            <div className="bg-slate-900 rounded-lg p-4">
              <div className="text-xs font-bold text-white font-mono mb-3">DAILY ACCURACY (last 30 days)</div>
              <div className="flex items-end gap-1 h-20">
                {accuracy.daily.slice(-30).map((day, i) => {
                  const pct = day.accuracy;
                  const h   = Math.round(pct * 80);
                  const col = pct >= 0.90 ? "bg-emerald-500" : pct >= 0.75 ? "bg-amber-500" : pct >= 0.60 ? "bg-orange-500" : "bg-rose-500";
                  return (
                    <div key={i} className="flex-1 flex flex-col items-center gap-0.5" title={`${day.date}: ${(pct*100).toFixed(0)}% (${day.matches} matches)`}>
                      <div className={`w-full rounded-t ${col} opacity-80 hover:opacity-100 transition`} style={{ height: `${Math.max(4, h)}px` }} />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[9px] text-slate-500 font-mono mt-1">
                <span>{accuracy.daily[Math.max(0, accuracy.daily.length-30)]?.date}</span>
                <span>{accuracy.daily[accuracy.daily.length-1]?.date}</span>
              </div>
              <div className="flex gap-3 mt-2 text-[10px] font-mono">
                <span className="flex items-center gap-1"><span className="w-2 h-2 bg-emerald-500 rounded inline-block"/> ≥90%</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 bg-amber-500 rounded inline-block"/> ≥75%</span>
                <span className="flex items-center gap-1"><span className="w-2 h-2 bg-rose-500 rounded inline-block"/> &lt;60%</span>
              </div>
            </div>
          )}
        </div>
      )}

      {activeSubTab === "calibration" && calibData && (
        <div className="space-y-4">
          <div className="bg-slate-900 rounded-lg p-4">
            <div className="text-xs font-bold text-white font-mono mb-3">
              SELF-TUNING CALIBRATION — Empirical vs Model Reliability
            </div>
            <p className="text-[11px] text-slate-400 mb-3">
              Based on {calibData.families?.reduce((s,f)=>s+f.total,0) ?? 0} verified picks from performance log.
              Green = increase reliability, Red = decrease, Grey = stable.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-xs font-mono">
                <thead className="text-[10px] uppercase text-slate-400 border-b border-slate-700">
                  <tr>
                    <th className="text-left py-2 px-2">Family</th>
                    <th className="text-center py-2">Picks</th>
                    <th className="text-center py-2">Observed</th>
                    <th className="text-center py-2">Current</th>
                    <th className="text-center py-2">Suggested</th>
                    <th className="text-center py-2">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-700">
                  {(calibData.families ?? []).map((f) => (
                    <tr key={f.family} className="hover:bg-slate-800">
                      <td className="py-2 px-2 text-slate-200 font-medium">{f.family}</td>
                      <td className="py-2 text-center text-slate-400">{f.total}</td>
                      <td className="py-2 text-center font-bold text-white">{f.observedPct}</td>
                      <td className="py-2 text-center text-slate-400">{f.currentCoeff.toFixed(2)}</td>
                      <td className="py-2 text-center text-amber-300">{f.suggestedCoeff.toFixed(2)}</td>
                      <td className="py-2 text-center">
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${f.action.includes("INCREASE") ? "bg-emerald-500/20 text-emerald-300" : f.action.includes("DECREASE") ? "bg-rose-500/20 text-rose-300" : "bg-slate-700/50 text-slate-400"}`}>
                          {f.action}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatCard label="Overall Accuracy" value={`${(data.overallAccuracy * 100).toFixed(1)}%`} sub={`${data.totalHits}H ${data.totalMisses}M / ${data.totalVerified} verified`} color={data.overallAccuracy >= 0.8 ? "text-emerald-300" : data.overallAccuracy >= 0.6 ? "text-amber-300" : "text-rose-300"} />
        <StatCard label="Total Matches" value={String(data.totalMatches)} sub={`${data.perfectMatches} perfect, ${data.totalMatches - data.perfectMatches} with misses`} color="text-amber-300" />
        <StatCard label="Picks Breakdown" value={`${data.totalHits}H / ${data.totalMisses}M`} sub={`${data.totalPending} pending to resolve`} color="text-white" />
        <StatCard label="Current Streak" value={`${data.currentStreak}${data.streakType ?? ""}`} sub={data.streakType === "W" ? "consecutive perfect" : data.streakType === "L" ? "consecutive with misses" : "no data"} color={data.streakType === "W" ? "text-emerald-300" : "text-rose-300"} />
      </div>

      {data.tierSweep && (
        <div>
          <div className="mb-2 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h3 className="text-sm font-bold text-white">Tier Win Rate <span className="text-slate-400 font-normal">— clean-sweep (all legs hit)</span></h3>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { key: "top1" as const, label: "TOP 1", desc: "Single safest pick" },
              { key: "top3" as const, label: "TOP 3", desc: "Safest treble" },
              { key: "top5" as const, label: "TOP 5", desc: "Safest 5-fold" },
              { key: "top10" as const, label: "TOP 10", desc: "Full slip" },
            ].map((t) => {
              const rate = data.tierSweep![t.key];
              const n = data.tierSweep!.counts[t.key];
              const color = rate >= 0.9 ? "text-emerald-300" : rate >= 0.75 ? "text-cyan-300" : rate >= 0.6 ? "text-amber-300" : "text-rose-300";
              const bar = rate >= 0.9 ? "bg-emerald-500" : rate >= 0.75 ? "bg-cyan-500" : rate >= 0.6 ? "bg-amber-500" : "bg-rose-500";
              return (
                <div key={t.key} className="bg-slate-900 rounded-lg p-4">
                  <div className="flex items-baseline justify-between">
                    <span className="text-xs font-bold text-white font-mono">{t.label}</span>
                    <span className={`text-2xl font-extrabold font-mono ${color}`}>{n > 0 ? `${(rate * 100).toFixed(0)}%` : "—"}</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">{t.desc}</div>
                  <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div className={`h-full rounded-full ${bar}`} style={{ width: `${rate * 100}%` }} />
                  </div>
                  <div className="text-[10px] text-slate-500 mt-1 font-mono">{n} settled</div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {data.top1.total > 0 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="bg-slate-900 rounded-lg p-4">
            <div className="text-xs text-slate-400 font-mono mb-1">TOP 1 PICK ACCURACY</div>
            <div className={`text-2xl font-extrabold font-mono ${data.top1.accuracy >= 0.8 ? "text-emerald-300" : data.top1.accuracy >= 0.6 ? "text-amber-300" : "text-rose-300"}`}>
              {(data.top1.accuracy * 100).toFixed(0)}%
            </div>
            <div className="text-[10px] text-slate-400 mt-1">{data.top1.hits} hit / {data.top1.total - data.top1.hits} miss across {data.top1.total} matches</div>
            <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
              <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${data.top1.accuracy * 100}%` }} />
            </div>
          </div>
          <div className="bg-slate-900 rounded-lg p-4">
            <div className="text-xs text-slate-400 font-mono mb-1">TOP 3 PICKS ACCURACY</div>
            <div className={`text-2xl font-extrabold font-mono ${data.top3.accuracy >= 0.8 ? "text-emerald-300" : data.top3.accuracy >= 0.6 ? "text-amber-300" : "text-rose-300"}`}>
              {(data.top3.accuracy * 100).toFixed(0)}%
            </div>
            <div className="text-[10px] text-slate-400 mt-1">{data.top3.hits} hit / {data.top3.total - data.top3.hits} miss across {data.top3.total} picks</div>
            <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
              <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${data.top3.accuracy * 100}%` }} />
            </div>
          </div>
          <div className="bg-slate-900 rounded-lg p-4">
            <div className="text-xs text-slate-400 font-mono mb-1">TOP 10 PICKS ACCURACY</div>
            <div className={`text-2xl font-extrabold font-mono ${data.top10.accuracy >= 0.8 ? "text-emerald-300" : data.top10.accuracy >= 0.6 ? "text-amber-300" : "text-rose-300"}`}>
              {(data.top10.accuracy * 100).toFixed(0)}%
            </div>
            <div className="text-[10px] text-slate-400 mt-1">{data.top10.hits} hit / {data.top10.total - data.top10.hits} miss across {data.top10.total} picks</div>
            <div className="mt-2 h-2 bg-slate-800 rounded-full overflow-hidden">
              <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${data.top10.accuracy * 100}%` }} />
            </div>
          </div>
        </div>
      )}

      {data.leagueBreakdown.length > 0 && (
        <div>
          <div className="mb-2 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h3 className="text-sm font-bold text-white">Accuracy by League</h3>
          </div>
          <div className="bg-slate-900 rounded-lg overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead className="bg-slate-800 text-[11px] uppercase text-slate-400">
                <tr>
                  <th className="px-3 py-2 text-left">League</th>
                  <th className="px-3 py-2 text-center">Matches</th>
                  <th className="px-3 py-2 text-center">Hits</th>
                  <th className="px-3 py-2 text-center">Misses</th>
                  <th className="px-3 py-2 text-right">Accuracy</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700">
                {data.leagueBreakdown.map((lg) => (
                  <tr key={lg.league}>
                    <td className="px-3 py-2 text-slate-200 font-medium">{lg.league}</td>
                    <td className="px-3 py-2 text-center text-slate-300">{lg.matches}</td>
                    <td className="px-3 py-2 text-center text-emerald-300">{lg.hits}</td>
                    <td className="px-3 py-2 text-center text-rose-300">{lg.misses}</td>
                    <td className="px-3 py-2 text-right">
                      <span className={lg.accuracy >= 0.8 ? "text-emerald-300 font-bold" : lg.accuracy >= 0.6 ? "text-amber-300" : "text-rose-300"}>
                        {(lg.accuracy * 100).toFixed(0)}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {accaPerf && accaPerf.total > 0 && (
        <div>
          <div className="mb-2 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h3 className="text-sm font-bold text-white">Accumulator Performance</h3>
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-7 mb-3">
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-xl font-extrabold font-mono text-amber-300">{accaPerf.total}</div>
              <div className="text-[10px] text-slate-400">Total Slips</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-xl font-extrabold font-mono text-emerald-300">{accaPerf.won}</div>
              <div className="text-[10px] text-slate-400">Won</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-xl font-extrabold font-mono text-rose-300">{accaPerf.lost}</div>
              <div className="text-[10px] text-slate-400">Lost</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-xl font-extrabold font-mono text-slate-300">{accaPerf.void}</div>
              <div className="text-[10px] text-slate-400">Void / Refunded</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className="text-xl font-extrabold font-mono text-amber-300">{accaPerf.pending}</div>
              <div className="text-[10px] text-slate-400">Pending</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className={`text-xl font-extrabold font-mono ${accaPerf.winRate === null ? "text-slate-400" : accaPerf.winRate >= 50 ? "text-emerald-300" : "text-rose-300"}`}>
                {accaPerf.winRate === null ? "—" : `${accaPerf.winRate.toFixed(0)}%`}
              </div>
              <div className="text-[10px] text-slate-400">Win Rate</div>
            </div>
            <div className="bg-slate-900 rounded-lg p-3 text-center">
              <div className={`text-xl font-extrabold font-mono ${accaPerf.roi === null ? "text-slate-400" : accaPerf.roi >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                {accaPerf.roi === null ? "—" : `${accaPerf.roi >= 0 ? "+" : ""}${accaPerf.roi.toFixed(1)}%`}
              </div>
              <div className="text-[10px] text-slate-400">ROI</div>
            </div>
          </div>
          <div className="bg-slate-900 rounded-lg divide-y divide-slate-700">
            {accaPerf.slips.map(s => (
              <div key={s.id} className="flex items-center justify-between px-4 py-2 text-xs">
                <div>
                  <span className="text-white font-medium">{s.name}</span>
                  <span className="text-slate-400 ml-2">{s.legs} legs | odds {s.odds?.toFixed(2)}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-400 font-mono">
                    ${(s.stake ?? 10).toFixed(0)} → {s.status === "pending" ? `$${s.potentialReturn.toFixed(2)} quoted` : s.actualReturn === null ? "payout unavailable" : `$${s.actualReturn.toFixed(2)} returned`}
                  </span>
                  <span className={`rounded px-2 py-0.5 text-[10px] font-bold font-mono ${
                    s.status === "won" ? "bg-emerald-500/20 text-emerald-300" :
                    s.status === "lost" ? "bg-rose-500/20 text-rose-300" :
                    s.status === "void" ? "bg-slate-500/20 text-slate-300" : "bg-amber-500/20 text-amber-300"
                  }`}>{s.status.toUpperCase()}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <div className="mb-2 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
          <h3 className="text-sm font-bold text-white">Match-by-Match History</h3>
        </div>
        <div className="space-y-3">
          {data.recentMatches.map((m) => {
            const perfect = m.misses === 0 && m.hits > 0;
            return (
              <div key={m.id} className="bg-slate-900 rounded-lg p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <div>
                    <span className="text-sm font-bold text-white">{m.matchLabel}</span>
                    <span
                      className="ml-2 text-xs text-slate-400 font-mono"
                      title={m.actualResultStatus === "verified"
                        ? `Verified by ${m.actualResultSource ?? "a trusted provider"}`
                        : m.actualResultReason ?? undefined}
                    >
                      {actualResultLabel(m)}
                    </span>
                    <span className="ml-2 text-xs text-slate-500">{m.league} | {m.matchDate}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    {m.pending > 0 && (
                      <div className="flex items-center gap-2">
                        <span className="rounded px-2 py-1 text-[10px] font-mono bg-amber-500/20 text-amber-300 border border-amber-500/30">
                          {m.pending} to resolve
                        </span>
                        <button
                          onClick={async () => {
                            setResolvingId(m.id);
                            try {
                              await fetch("/api/verify-pending", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ performanceId: m.id }),
                              });
                              await refreshPerformance();
                            } catch {
                              // keep the button usable if the request fails
                            } finally {
                              setResolvingId(null);
                            }
                          }}
                          disabled={resolvingId === m.id}
                          className={`${ACTION_BLUE} px-2.5 py-1 text-[10px] font-mono`}
                        >
                          {resolvingId === m.id ? "Searching..." : "Web Search"}
                        </button>
                      </div>
                    )}
                    <div className={`rounded px-2 py-1 text-xs font-bold font-mono ${
                      perfect ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30" :
                      m.misses > 0 ? "bg-rose-500/20 text-rose-300 border border-rose-500/30" :
                      "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                    }`}>
                      {m.hits}H {m.misses}M / {m.totalPicks}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-1">
                  {m.top10Detail.map((pick, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs bg-slate-800 rounded px-2 py-1.5">
                      <span className={`w-12 shrink-0 text-right font-mono font-bold ${
                        pick.outcome === "HIT" ? "text-emerald-400" : pick.outcome === "MISS" ? "text-rose-400" : "text-amber-400"
                      }`}>
                        {pick.outcome}
                      </span>
                      <span className="text-slate-200 truncate flex-1">{pick.name}</span>
                      <span className="text-slate-400 shrink-0">{pick.selection}</span>
                      {pick.outcome === "PENDING" && (
                        <span className="flex gap-1 shrink-0 ml-1">
                          <button
                            onClick={async () => {
                              try {
                                await fetch("/api/performance/resolve", {
                                  method: "POST",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ performanceId: m.id, pickIndex: i, outcome: "HIT" }),
                                });
                                await refreshPerformance();
                              } catch { /* ignore network failures */ }
                            }}
                            className={`${ACTION_EMERALD} min-w-[44px] px-2 py-0.5 text-[10px]`}
                          >
                            HIT
                          </button>
                          <button
                            onClick={async () => {
                              try {
                                await fetch("/api/performance/resolve", {
                                  method: "POST",
                                  headers: { "Content-Type": "application/json" },
                                  body: JSON.stringify({ performanceId: m.id, pickIndex: i, outcome: "MISS" }),
                                });
                                await refreshPerformance();
                              } catch { /* ignore network failures */ }
                            }}
                            className={`${ACTION_ROSE} min-w-[44px] px-2 py-0.5 text-[10px]`}
                          >
                            MISS
                          </button>
                        </span>
                      )}
                    </div>
                  ))}
                </div>
               </div>
            );
          })}
        </div>
      </div>

      {/* Accuracy Trend Panel */}
      {activeSubTab === "accuracy" && accuracy && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: "30-Day Accuracy", val: accuracy.cumulative?.accuracyPct ?? "—", color: (accuracy.cumulative?.accuracy ?? 0) >= 0.90 ? "text-emerald-300" : "text-amber-300" },
              { label: "Last 7 Days",     val: accuracy.rolling7d?.accuracyPct ?? "—", color: "text-cyan-300" },
              { label: "Matches Logged",  val: String(accuracy.cumulative?.matches ?? 0), color: "text-white" },
              { label: "Trend",           val: accuracy.cumulative?.trend ?? "—", color: (accuracy.cumulative?.trend ?? "").includes("↑") ? "text-emerald-300" : "text-amber-300" },
            ].map((c) => (
              <div key={c.label} className="bg-slate-900 rounded-lg p-3 text-center border border-slate-700">
                <div className={`text-xl font-extrabold font-mono ${c.color}`}>{c.val}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">{c.label}</div>
              </div>
            ))}
          </div>
          {accuracy.daily && accuracy.daily.length > 0 && (
            <div className="bg-slate-900 rounded-lg p-4">
              <div className="text-xs font-bold text-white font-mono mb-3">DAILY ACCURACY — last {accuracy.daily.length} days</div>
              <div className="flex items-end gap-0.5 h-24">
                {accuracy.daily.slice(-30).map((day, i) => {
                  const pct = day.accuracy;
                  const h   = Math.max(4, Math.round(pct * 96));
                  const col = pct >= 0.90 ? "bg-emerald-500" : pct >= 0.75 ? "bg-amber-500" : pct >= 0.60 ? "bg-orange-500" : "bg-rose-500";
                  return (
                    <div key={i} className="flex-1 flex items-end" title={`${day.date}: ${(pct*100).toFixed(0)}% (${day.matches} matches)`}>
                      <div className={`w-full rounded-t ${col} opacity-75 hover:opacity-100 transition`} style={{ height: `${h}px` }} />
                    </div>
                  );
                })}
              </div>
              <div className="flex justify-between text-[9px] text-slate-500 font-mono mt-1">
                <span>{accuracy.daily[Math.max(0,accuracy.daily.length-30)]?.date}</span>
                <span>{accuracy.daily[accuracy.daily.length-1]?.date}</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Calibration Panel */}
      {activeSubTab === "calibration" && calibData && (
        <div className="bg-slate-900 rounded-lg p-4">
          <div className="text-xs font-bold text-white font-mono mb-2">SELF-TUNING CALIBRATION</div>
          <p className="text-[11px] text-slate-400 mb-3">Empirical hit rates vs current model reliability coefficients. Updates automatically from performance log.</p>
          <div className="overflow-x-auto">
            <table className="w-full text-xs font-mono">
              <thead className="text-[10px] uppercase text-slate-400 border-b border-slate-700">
                <tr>
                  <th className="text-left py-2 px-2">Family</th>
                  <th className="text-center py-2">Picks</th>
                  <th className="text-center py-2">Observed</th>
                  <th className="text-center py-2">Model</th>
                  <th className="text-center py-2">Suggested</th>
                  <th className="text-center py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-700">
                {(calibData.families ?? []).map((f) => (
                  <tr key={f.family} className="hover:bg-slate-800">
                    <td className="py-2 px-2 text-slate-200 font-medium">{f.family}</td>
                    <td className="py-2 text-center text-slate-400">{f.total}</td>
                    <td className="py-2 text-center font-bold text-white">{f.observedPct}</td>
                    <td className="py-2 text-center text-slate-400">{f.currentCoeff.toFixed(2)}</td>
                    <td className="py-2 text-center text-amber-300">{f.suggestedCoeff.toFixed(2)}</td>
                    <td className="py-2 text-center">
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${f.action.includes("INCREASE") ? "bg-emerald-500/20 text-emerald-300" : f.action.includes("DECREASE") ? "bg-rose-500/20 text-rose-300" : "bg-slate-700/50 text-slate-400"}`}>
                        {f.action}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function StatCard({ label, value, sub, color }: { label: string; value: string; sub: string; color: string }) {
  return (
    <div className="bg-slate-900 rounded-lg p-4 text-center">
      <div className={`text-2xl font-extrabold font-mono ${color}`}>{value}</div>
      <div className="text-xs text-white font-medium mt-1">{label}</div>
      <div className="text-[10px] text-slate-400 mt-0.5">{sub}</div>
    </div>
  );
}

// --------------- ACCUMULATOR PAGE ---------------
interface AccaPick {
  matchLabel: string;
  league: string;
  homeTeam: string;
  awayTeam: string;
  homeLogo: string | null;
  awayLogo: string | null;
  marketName: string;
  selection: string;
  hitRate: number;
  fairOdds: number;
  reason: string;
  family: string;
  date: string;
  fixtureId?: string;
  leagueSlug?: string;
  valueEdge?: number;
  bookOdds?: number | null;
  bookProvider?: string | null;
  oddsSource?: "book" | "model_derived";
  outcome?: "HIT" | "MISS" | "PUSH" | "VOID" | "PENDING";
  odds?: number | string;
  finalScore?: string;
}

interface Acca {
  name: string;
  picks: AccaPick[];
  combinedProbability: number;
  /** Null when at least one leg has no direct bookmaker quote. */
  combinedOdds: number | null;
  /** Model point-price product; reference only, never a payout quote. */
  combinedFairOdds: number;
  legs: number;
  risk: "LOW" | "MEDIUM" | "HIGH";
  type?: "highhit" | "value";
}

interface SavedSlip {
  id: number;
  name: string;
  slipType: string;
  picks: AccaPick[];
  combinedOdds: number;
  effectiveOdds?: number | null;
  actualReturn?: number | null;
  pnl?: number | null;
  combinedProb: number;
  stake: number | null;
  status: string;
  priceProvenance?: "verified_book" | "unverified";
  createdAt: string;
}

type AccaStats = {
  total: number; won: number; lost: number; void: number; pending: number; unverified: number; settled: number;
  winRate: number | null; roi: number | null; totalStaked: number; totalReturns: number; totalPnl: number;
  slips: Array<{ id: number; name: string; type: string; legs: number; odds: number; prob: number; stake: number | null; status: string; potentialReturn: number; actualReturn: number | null; pnl: number | null }>;
};

function AccumulatorPage() {
  const [accas, setAccas]               = useState<Acca[]>([]);
  const [loading, setLoading]           = useState(true);
  const [totalAnalysed, setTotalAnalysed] = useState(0);
  const [sourceRejectedMatches, setSourceRejectedMatches] = useState(0);
  const [accaMessage, setAccaMessage] = useState<string | null>(null);
  const [accaTab, setAccaTab]           = useState<"highhit" | "value" | "slips" | "performance">("highhit");
  const [savedSlips, setSavedSlips]     = useState<SavedSlip[]>([]);
  const [authRequired, setAuthRequired] = useState(false);
  const [verifying, setVerifying]       = useState(false);
  const [verifyMsg, setVerifyMsg]       = useState<string | null>(null);
  const [perfData, setPerfData]         = useState<{ all: AccaStats; highHit: AccaStats; value: AccaStats } | null>(null);

  const loadAll = useCallback(() => {
    fetch("/api/accumulator").then(r => r.json()).then((d: {
      accumulators: Acca[];
      totalMatchesAnalysed: number;
      sourceRejectedMatches?: number;
      message?: string;
    }) => {
      setAccas(d.accumulators ?? []);
      setTotalAnalysed(d.totalMatchesAnalysed ?? 0);
      setSourceRejectedMatches(d.sourceRejectedMatches ?? 0);
      setAccaMessage(d.message ?? null);
    }).catch(() => {}).finally(() => setLoading(false));
    fetch("/api/slips").then((r) => {
      if (r.status === 401) {
        setAuthRequired(true);
        setSavedSlips([]);
        throw new Error("Authorization required");
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((d: { slips: SavedSlip[] }) => setSavedSlips(d.slips ?? [])).catch(() => {});
    fetch("/api/performance").then((r) => {
      if (r.status === 401) {
        setAuthRequired(true);
        setPerfData(null);
        throw new Error("Authorization required");
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((d: { accumulatorPerformance?: { all: AccaStats; highHit: AccaStats; value: AccaStats } }) => {
      setPerfData(d.accumulatorPerformance ?? null);
    }).catch(() => {});
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);

  // Auto-verify on mount + every 5 minutes while tab is open
  useEffect(() => {
    const autoVerify = () => {
      fetch("/api/accumulator/verify", { method: "POST" })
        .then(r => r.json())
        .then((d: { settled?: number }) => { if ((d.settled ?? 0) > 0) loadAll(); })
        .catch(() => {});
    };
    autoVerify();
    const t = setInterval(autoVerify, 5 * 60 * 1000);
    return () => clearInterval(t);
  }, [loadAll]);

  async function manualVerify() {
    setVerifying(true); setVerifyMsg(null);
    try {
      const r = await fetch("/api/accumulator/verify", { method: "POST" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as { settled?: number; won?: number; lost?: number; stillPending?: number };
      setVerifyMsg(`✓ ${d.settled ?? 0} settled (${d.won ?? 0} won, ${d.lost ?? 0} lost) · ${d.stillPending ?? 0} still pending`);
      loadAll();
    } catch {
      setVerifyMsg("Verification failed — please try again.");
    } finally {
      setVerifying(false);
    }
  }

  async function deleteSlip(id: number) {
    try {
      await fetch("/api/slips", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, status: "void" }) });
    } catch { /* ignore network failures */ }
    loadAll();
  }

  async function updateStake(slipId: number, stake: number) {
    // Update stake via slips endpoint
    try {
      await fetch("/api/slips", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: slipId, stake }) });
    } catch { /* ignore network failures */ }
    loadAll();
  }

  const valueAccas = accas.filter((a) => a.picks.some((p) => (p.valueEdge ?? 0) > 0));
  const verifiedSlips = savedSlips.filter((s) => s.priceProvenance === "verified_book");
  const unverifiedSlips = savedSlips.filter((s) => s.priceProvenance !== "verified_book");
  const pendingSlips = verifiedSlips.filter((s) => s.status === "pending");
  const wonSlips = verifiedSlips.filter((s) => s.status === "won" && s.pnl !== null && s.pnl !== undefined);
  const lostSlips = verifiedSlips.filter((s) => s.status === "lost" && s.pnl !== null && s.pnl !== undefined);
  const voidSlips = verifiedSlips.filter((s) => s.status === "void" && s.actualReturn !== null && s.actualReturn !== undefined);
  const performanceSlips = [...wonSlips, ...lostSlips];
  const overallPnl = performanceSlips.length > 0
    ? performanceSlips.reduce((sum, slip) => sum + (slip.pnl ?? 0), 0)
    : null;
  const winRate = performanceSlips.length > 0
    ? (wonSlips.length / performanceSlips.length) * 100
    : null;

  if (loading) return <LoadingGrid label="Scanning upcoming matches…" />;

  return (
    <div className="space-y-4">
      {/* Header + stats */}
      <div className="bg-slate-900 rounded-lg p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-white">ACCUMULATORS</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              {totalAnalysed} matches analysed · {savedSlips.length} slips tracked
              {sourceRejectedMatches > 0 ? ` · ${sourceRejectedMatches} evidence-gated` : ""}
            </p>
          </div>
          {savedSlips.length > 0 && (
            <div className="flex gap-3 text-xs font-mono flex-wrap">
              <span className="text-slate-400">Pending: <strong className="text-amber-300">{pendingSlips.length}</strong></span>
              <span className="text-slate-400">Won: <strong className="text-emerald-300">{wonSlips.length}</strong></span>
              <span className="text-slate-400">Lost: <strong className="text-rose-300">{lostSlips.length}</strong></span>
              <span className="text-slate-400">Refunded: <strong className="text-slate-300">{voidSlips.filter(s => s.actualReturn !== null && s.actualReturn !== undefined).length}</strong></span>
              <span className="text-slate-400">Win Rate: <strong className={winRate === null ? "text-slate-400" : winRate >= 50 ? "text-emerald-300" : "text-rose-300"}>{winRate === null ? "—" : `${winRate.toFixed(0)}%`}</strong></span>
              <span className="text-slate-400">P&L: <strong className={overallPnl === null ? "text-slate-400" : overallPnl >= 0 ? "text-emerald-300" : "text-rose-300"}>{overallPnl === null ? "—" : `${overallPnl >= 0 ? "+" : ""}$${overallPnl.toFixed(2)}`}</strong></span>
            </div>
          )}
        </div>
      </div>

      {sourceRejectedMatches > 0 ? (
        <div className="rounded-lg border border-amber-400/20 bg-amber-400/5 px-4 py-2 text-xs text-amber-200 font-mono">
          {accaMessage ?? `${sourceRejectedMatches} match(es) did not meet the field-attributed advanced-stat evidence gate.`}
        </div>
      ) : null}
      {unverifiedSlips.length > 0 && (
        <div role="status" className="rounded-lg border border-rose-400/20 bg-rose-400/5 px-4 py-2 text-xs text-rose-200 font-mono">
          {unverifiedSlips.length} stored slip(s) lack verifiable direct same-book quotes. Their payout and P&L are withheld and they are excluded from performance metrics pending manual review.
        </div>
      )}

      {/* Tabs */}
      <div className="flex gap-2 flex-wrap items-center">
        <button onClick={() => setAccaTab("highhit")}    className={`${CHIP} px-3 py-2 text-xs font-bold ${accaTab === "highhit"     ? CHIP_ON_AMBER   : CHIP_OFF}`}>🔒 High Hit</button>
        <button onClick={() => setAccaTab("value")}      className={`${CHIP} px-3 py-2 text-xs font-bold ${accaTab === "value"       ? CHIP_ON_EMERALD : CHIP_OFF}`}>💎 Value Bets</button>
        <button onClick={() => setAccaTab("slips")}      className={`${CHIP} px-3 py-2 text-xs font-bold ${accaTab === "slips"       ? CHIP_ON_CYAN    : CHIP_OFF}`}>
          📋 My Slips {pendingSlips.length > 0 && <span className="ml-1 rounded-full bg-amber-400 text-slate-950 text-[9px] px-1.5 py-0.5 font-black">{pendingSlips.length}</span>}
        </button>
        <button onClick={() => setAccaTab("performance")} className={`${CHIP} px-3 py-2 text-xs font-bold ${accaTab === "performance" ? CHIP_ON_VIOLET  : CHIP_OFF}`}>📊 Performance</button>

        {/* Auto-verify with manual trigger */}
        <button onClick={manualVerify} disabled={verifying}
          className={`${ACTION_EMERALD} ml-auto px-3 py-1.5 text-xs`}>
          {verifying ? "Verifying…" : "⚡ Verify Now"}
        </button>
      </div>

      {verifyMsg && (
        <div className="rounded-lg bg-emerald-500/10 border border-emerald-500/30 px-4 py-2 text-xs text-emerald-300 font-mono">{verifyMsg}</div>
      )}

      {/* ── HIGH HIT ── */}
      {accaTab === "highhit" && (
        accas.filter(a => a.type !== "value").length === 0 ? (
          <div className="bg-slate-900 rounded-lg p-10 text-center text-slate-400 text-sm font-mono">
            {accaMessage ?? "No accumulators available right now. Check back on match day."}
          </div>
        ) : (
          <div className="space-y-4">
            {accas.filter(a => a.type !== "value").map((acca, idx) => (
              <AccaCardRender key={`hh-${idx}`} acca={acca} onSave={loadAll} />
            ))}
          </div>
        )
      )}

      {/* ── VALUE BETS ── */}
      {accaTab === "value" && (
        valueAccas.length === 0 ? (
          <div className="bg-slate-900 rounded-lg p-10 text-center text-slate-400 text-sm font-mono">No value bet accumulators found. Check back closer to match kick-off.</div>
        ) : (
          <div className="space-y-4">
            {valueAccas.map((acca, idx) => (
              <AccaCardRender key={`val-${idx}`} acca={acca} onSave={loadAll} />
            ))}
          </div>
        )
      )}

      {/* ── MY SLIPS ── */}
      {accaTab === "slips" && (
        <div className="space-y-3">
          {authRequired ? (
            <AuthRequiredNotice onRetry={() => { setAuthRequired(false); loadAll(); }} />
          ) : savedSlips.length === 0 ? (
            <div className="bg-slate-900 rounded-lg p-10 text-center">
              <div className="text-2xl mb-3">📋</div>
              <div className="text-sm font-bold text-slate-300 mb-2">No slips tracked yet</div>
              <p className="text-xs text-slate-400 font-mono">Click &quot;Track Slip&quot; on any accumulator to start tracking.</p>
            </div>
          ) : (
            savedSlips.map((slip) => (
              <SavedSlipCard key={slip.id} slip={slip} onVerify={manualVerify} onDelete={deleteSlip} onUpdateStake={updateStake} />
            ))
          )}
        </div>
      )}

      {/* ── PERFORMANCE ── */}
      {accaTab === "performance" && (
        <div className="space-y-6">
          {authRequired ? <AuthRequiredNotice onRetry={() => { setAuthRequired(false); loadAll(); }} /> : (
            <>
          {/* Stats grid */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: "Total Slips",  val: String(savedSlips.length),          color: "text-white" },
              { label: "Won",          val: String(wonSlips.length),            color: "text-emerald-300" },
              { label: "Lost",         val: String(lostSlips.length),           color: "text-rose-300" },
              { label: "Void / Refunded", val: String(voidSlips.length),        color: "text-slate-300" },
              { label: "Win Rate",     val: winRate === null ? "—" : `${winRate.toFixed(0)}%`, color: winRate === null ? "text-slate-400" : winRate >= 50 ? "text-emerald-300" : "text-rose-300" },
              { label: "P&L",          val: overallPnl === null ? "—" : `${overallPnl >= 0 ? "+" : ""}$${overallPnl.toFixed(2)}`, color: overallPnl === null ? "text-slate-400" : overallPnl >= 0 ? "text-emerald-300" : "text-rose-300" },
            ].map((c) => (
              <div key={c.label} className="bg-slate-900 rounded-lg p-3 text-center border border-slate-700">
                <div className={`text-xl font-extrabold font-mono ${c.color}`}>{c.val}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">{c.label}</div>
              </div>
            ))}
          </div>
          {/* From /api/performance accumulatorPerformance */}
          {perfData ? (
            <div className="space-y-4">
              <div>
                <div className="mb-2 text-xs font-bold text-amber-300 font-mono">HIGH HIT ACCAS</div>
                <AccaPerfBlock data={perfData.highHit} />
              </div>
              <div>
                <div className="mb-2 text-xs font-bold text-emerald-300 font-mono">VALUE BET ACCAS</div>
                <AccaPerfBlock data={perfData.value} />
              </div>
              <div>
                <div className="mb-2 text-xs font-bold text-white font-mono">ALL COMBINED</div>
                <AccaPerfBlock data={perfData.all} />
              </div>
            </div>
          ) : (
            <div className="bg-slate-900 rounded-lg p-6 text-center text-slate-400 text-sm font-mono">
              Performance data builds automatically as slips are verified after matches.
            </div>
          )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// Saved Slip Card with full interaction
function SavedSlipCard({
  slip, onVerify, onDelete, onUpdateStake,
}: { slip: SavedSlip; onVerify: () => void; onDelete: (id: number) => void; onUpdateStake: (id: number, stake: number) => void }) {
  const [editingStake, setEditingStake] = useState(false);
  const [stakeVal, setStakeVal]         = useState(String(slip.stake ?? 10));
  const [expanded, setExpanded]         = useState(false);

  const picks = (slip.picks ?? []) as AccaPick[];
  const pending = picks.filter(p => !p.outcome || p.outcome === "PENDING").length;
  const allSettled = pending === 0 && picks.length > 0;
  const hasBookmakerPrices = slip.priceProvenance === "verified_book";
  const hasAuditedEffectiveOdds = slip.effectiveOdds !== null && slip.effectiveOdds !== undefined;
  const effectiveOdds = hasBookmakerPrices
    ? hasAuditedEffectiveOdds ? slip.effectiveOdds! : slip.combinedOdds
    : null;
  const oddsLabel = slip.status === "pending" ? "quoted" : hasAuditedEffectiveOdds ? "effective" : "saved";
  // Settled cash values come only from the immutable settlement audit;
  // quoted combined odds are not enough to reconstruct an actual payout.
  const actualReturn = hasBookmakerPrices ? slip.actualReturn ?? null : null;
  const shownPnl = hasBookmakerPrices ? slip.pnl ?? null : null;
  const hasSettlementAudit = slip.status === "pending" || (slip.pnl != null && slip.actualReturn != null);

  const missingSettlementAudit = (slip.status === "won" || slip.status === "lost") && !hasSettlementAudit;
  const statusColor = !hasBookmakerPrices || missingSettlementAudit ? "border-l-rose-500" :
                      slip.status === "won"  ? "border-l-emerald-500" :
                      slip.status === "lost" ? "border-l-rose-500" :
                      slip.status === "void" ? "border-l-slate-500" :
                                               "border-l-amber-500";

  return (
    <div className={`overflow-hidden rounded-2xl border border-slate-700 border-l-2 bg-slate-800 transition-all duration-200 hover:-translate-y-1 hover:shadow-2xl hover:shadow-slate-950/50 ${statusColor}`}>
      {/* Header */}
      <button onClick={() => setExpanded(e => !e)} className="block w-full cursor-pointer select-none p-3 text-left transition-all duration-200 hover:bg-slate-700 active:scale-[0.995]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-sm font-bold text-white">{slip.name}</div>
            <div className="text-[10px] text-slate-400 font-mono mt-0.5">
              {picks.length} legs · {hasBookmakerPrices ? `${oddsLabel} odds ${effectiveOdds?.toFixed(2) ?? "—"}` : "price provenance unverified"} · {formatUtcDate(slip.createdAt)}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {/* Per-leg outcome indicators */}
            <div className="flex gap-0.5">
              {picks.map((p, i) => (
                <span key={i} className={`inline-block w-3 h-3 rounded-sm text-[8px] flex items-center justify-center font-bold ${
                  p.outcome === "HIT"  ? "bg-emerald-500 text-white" :
                  p.outcome === "MISS" ? "bg-rose-500 text-white" :
                                         "bg-slate-600 text-slate-400"
                }`}>
                  {p.outcome === "HIT" ? "✓" : p.outcome === "MISS" ? "✗" : "·"}
                </span>
              ))}
            </div>
            {/* Status badge */}
            <span className={`rounded px-2 py-0.5 text-[10px] font-bold font-mono ${
              !hasBookmakerPrices || missingSettlementAudit ? "bg-rose-500/20 text-rose-300" :
              slip.status === "won"     ? "bg-emerald-500/20 text-emerald-300" :
              slip.status === "lost"   ? "bg-rose-500/20 text-rose-300" :
              slip.status === "void"   ? "bg-slate-500/20 text-slate-300" :
              allSettled               ? "bg-amber-500/20 text-amber-300" :
                                         "bg-slate-700/50 text-slate-400"
            }`}>
              {!hasBookmakerPrices
                ? "UNVERIFIED · REVIEW"
                : missingSettlementAudit
                  ? "SETTLEMENT AUDIT MISSING"
                  : slip.status === "won" ? "WON ✓" : slip.status === "lost" ? "LOST ✗" : slip.status === "void" ? actualReturn === null ? "CANCELLED" : "VOID · REFUNDED" : allSettled ? "SETTLED" : `${pending} PENDING`}
            </span>
            {/* Realised P&L excludes full-void refunds from win/loss samples. */}
            {shownPnl !== null && (
              <span className={`text-xs font-mono font-bold ${shownPnl > 0 ? "text-emerald-300" : shownPnl < 0 ? "text-rose-300" : "text-slate-300"}`}>
                {shownPnl >= 0 ? "+" : ""}${shownPnl.toFixed(2)}
              </span>
            )}
          </div>
        </div>

        {/* Stake editor inline */}
        <div className="mt-2 flex items-center gap-2" onClick={e => e.stopPropagation()}>
          <span className="text-[10px] text-slate-500 font-mono">Stake:</span>
          {editingStake && slip.status === "pending" ? (
            <div className="flex gap-1 items-center">
              <input value={stakeVal} onChange={e => setStakeVal(e.target.value)} type="number" min="1"
                className="w-16 rounded bg-slate-900 border border-slate-700 px-2 py-0.5 text-xs text-white outline-none font-mono" />
              <button onClick={() => { onUpdateStake(slip.id, parseFloat(stakeVal) || 10); setEditingStake(false); }}
                className={`${ACTION_AMBER} min-w-[44px] px-2 py-0.5 text-[10px]`}>Save</button>
              <button onClick={() => setEditingStake(false)} className={`${OUTLINE_ROSE} min-w-[44px] px-1.5 py-0.5 text-[10px]`}>✕</button>
            </div>
          ) : slip.status === "pending" ? (
            <button onClick={() => setEditingStake(true)} className="cursor-pointer select-none text-[10px] text-amber-300 font-mono transition-all duration-200 hover:text-amber-200 active:scale-95">
              ${slip.stake ?? 10} → {effectiveOdds === null ? "return unavailable" : `$${((slip.stake ?? 10) * effectiveOdds).toFixed(2)}`} · <span className="underline">edit</span>
            </button>
          ) : (
            <span className="text-[10px] text-slate-400 font-mono">
              Stake ${slip.stake ?? 10} · return {actualReturn === null ? "not audited" : `$${actualReturn.toFixed(2)}`}
            </span>
          )}
        </div>
      </button>

      {/* Expanded legs */}
      {expanded && (
        <div className="border-t border-slate-700">
          {picks.map((pick, i) => (
            <div key={i} className={`flex items-center gap-2 px-3 py-2 text-xs border-b border-slate-700 ${
              pick.outcome === "HIT"  ? "bg-emerald-500/5" :
              pick.outcome === "MISS" ? "bg-rose-500/5" : ""
            }`}>
              <span className={`w-4 h-4 rounded flex items-center justify-center shrink-0 font-bold text-[10px] ${
                pick.outcome === "HIT"  ? "bg-emerald-500 text-white" :
                pick.outcome === "MISS" ? "bg-rose-500 text-white" :
                                           "bg-slate-600/50 text-slate-400"
              }`}>{pick.outcome === "HIT" ? "✓" : pick.outcome === "MISS" ? "✗" : i+1}</span>
              <div className="flex-1 min-w-0">
                <div className="text-slate-200 font-medium truncate">{pick.matchLabel}</div>
                <div className="text-[10px] text-slate-400 font-mono truncate">{pick.marketName} · {pick.selection}</div>
              </div>
              <div className="text-right shrink-0">
                <div className="text-emerald-300 font-mono font-bold text-[11px]">{(pick.hitRate * 100).toFixed(0)}%</div>
                <div className="text-slate-500 font-mono text-[9px]">{pick.date}</div>
              </div>
            </div>
          ))}
          <div className="flex gap-2 px-3 py-2 bg-slate-800">
            <button onClick={onVerify} className={`${ACTION_EMERALD} min-w-[44px] px-3 py-1 text-[10px]`}>⚡ Re-verify</button>
            <button onClick={() => onDelete(slip.id)} className={`${OUTLINE_ROSE} min-w-[44px] px-3 py-1 text-[10px]`}>🗑 Delete</button>
          </div>
        </div>
      )}
    </div>
  );
}

function AccaCardRender({ acca, onSave }: { acca: Acca; onSave?: () => void }) {
  const [stake, setStake]     = useState(10);
  const [saving, setSaving]   = useState(false);
  const [saved, setSaved]     = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const hasBookmakerPrices = acca.combinedOdds !== null && acca.picks.every((pick) =>
    pick.oddsSource === "book" && typeof pick.bookOdds === "number" && Number.isFinite(pick.bookOdds) && pick.bookOdds > 1,
  );

  async function trackSlip() {
    if (!hasBookmakerPrices) return;
    setSaveError(null);
    setSaving(true);
    try {
      const r = await fetch("/api/slips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: acca.name,
          slipType: acca.type ?? "highhit",
          picks: acca.picks,
          combinedOdds: acca.combinedOdds,
          combinedProb: acca.combinedProbability,
          stake,
        }),
      });
      const response = await r.json().catch(() => ({})) as { error?: string };
      if (!r.ok) throw new Error(response.error ?? `HTTP ${r.status}`);
      setSaved(true);
      onSave?.();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Unable to track this slip.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`${CARD_SURFACE} overflow-hidden`}>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-slate-700">
        <div>
          <h3 className="text-sm font-bold text-white">{acca.name}</h3>
          <span className="text-xs text-slate-400 font-mono">{acca.legs} legs</span>
        </div>
        <div className="flex items-center gap-3">
          <div className={`rounded px-2 py-1 text-xs font-bold font-mono border ${
            acca.risk === "LOW"    ? "bg-emerald-500/20 border-emerald-500/30 text-emerald-300" :
            acca.risk === "MEDIUM" ? "bg-amber-500/20 border-amber-500/30 text-amber-300" :
                                     "bg-rose-500/20 border-rose-500/30 text-rose-300"
          }`}>{acca.risk} RISK</div>
          <div className="text-right">
            {acca.combinedOdds !== null ? (
              <>
                <div className="text-lg font-extrabold font-mono text-amber-300">{acca.combinedOdds.toFixed(2)}</div>
                <div className="text-[10px] text-slate-400">same-book combined quote</div>
              </>
            ) : (
              <>
                <div className="text-lg font-extrabold font-mono text-slate-300">{acca.combinedFairOdds.toFixed(2)}</div>
                <div className="text-[10px] text-slate-400">model fair ref · no combined quote</div>
              </>
            )}
          </div>
          <div className="text-right">
            <div className="text-lg font-extrabold font-mono text-emerald-300">{(acca.combinedProbability * 100).toFixed(1)}%</div>
            <div className="text-[10px] text-slate-400">prob</div>
          </div>
        </div>
      </div>

      {/* Picks */}
      <div className="divide-y divide-slate-700">
        {acca.picks.map((pick, i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-2.5">
            <span className="text-xs font-mono text-slate-500 w-5 shrink-0">{i + 1}.</span>
            <div className="min-w-0 flex-1">
              <div className="text-sm text-white font-medium truncate">{pick.matchLabel}</div>
              <div className="text-[10px] text-slate-400 font-mono">{pick.league} · {pick.date}</div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-[10px] font-mono text-amber-300 font-bold">{pick.marketName}</div>
              <span className="rounded bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-[10px] font-mono font-bold text-emerald-300">{pick.selection}</span>
            </div>
            <div className="text-right shrink-0 min-w-20">
              <div className="text-sm font-bold font-mono text-emerald-300">{(pick.hitRate * 100).toFixed(0)}%</div>
              {pick.oddsSource === "book" && typeof pick.bookOdds === "number" ? (
                <div className="text-[9px] text-amber-200 font-mono">
                  Price {pick.bookOdds.toFixed(2)} · {pick.bookProvider ?? "provider unknown"}
                </div>
              ) : (
                <div className="text-[9px] text-slate-400 font-mono">Fair {pick.fairOdds.toFixed(2)} · no quote</div>
              )}
              {(pick.valueEdge ?? 0) > 0 && pick.oddsSource === "book" && (
                <div className="text-[9px] text-cyan-300 font-mono">+{((pick.valueEdge ?? 0) * 100).toFixed(1)}% edge</div>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Stake + Track footer */}
      <div className="p-3 bg-slate-800 border-t border-slate-700">
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400 font-mono">Stake:</span>
            <input
              type="number" min="1" value={stake}
              onChange={e => setStake(Math.max(1, parseInt(e.target.value) || 1))}
              className="w-16 rounded bg-slate-900 border border-slate-700 px-2 py-1 text-xs text-white outline-none font-mono focus:border-amber-400"
            />
            {hasBookmakerPrices ? (
              <>
                <span className="text-xs text-slate-400 font-mono">quoted return →</span>
                <span className="text-xs font-bold text-amber-300 font-mono">${(stake * acca.combinedOdds!).toFixed(2)}</span>
              </>
            ) : (
              <span className="text-[10px] text-slate-400 font-mono">Model fair reference only; not a bookmaker payout.</span>
            )}
          </div>
          <div className="ml-auto flex flex-col items-end gap-1">
            {saved ? (
              <span className="rounded bg-emerald-500/20 border border-emerald-500/40 px-3 py-1.5 text-xs font-bold text-emerald-300 font-mono">✓ Tracked</span>
            ) : (
              <button onClick={trackSlip} disabled={saving || !hasBookmakerPrices}
                title={!hasBookmakerPrices ? "Every leg needs a current direct bookmaker quote before this slip can be tracked." : undefined}
                className={`${ACTION_AMBER} px-4 py-1.5 text-xs disabled:cursor-not-allowed disabled:opacity-50`}>
                {saving ? "Saving…" : hasBookmakerPrices ? "📋 Track Slip" : "Bookmaker quote required"}
              </button>
            )}
            {saveError && <span role="alert" className="max-w-64 text-right text-[10px] text-rose-300">{saveError}</span>}
          </div>
        </div>
        <p className="mt-2 text-[9px] text-slate-500">Quotes are snapshots from the named source. Confirm the price with the bookmaker before placing a bet.</p>
      </div>
    </div>
  );
}

// --------------- CHAT ASSISTANT ---------------
interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  sources?: Array<{ title: string; url: string; snippet: string }>;
}

function ChatAssistant() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);

  async function send() {
    const msg = input.trim();
    if (!msg || loading) return;

    const userMsg: ChatMessage = { role: "user", content: msg };
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: msg }),
      });
      const data = await res.json() as { answer?: string; sources?: Array<{ title: string; url: string; snippet: string }> };
      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: data.answer ?? "No answer found.",
        sources: data.sources,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      setMessages((prev) => [...prev, { role: "assistant", content: "Search failed. Please try again." }]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Ask Anything</h2>
        <p className="text-xs text-slate-400 mt-1">Web search assistant — ask about players, transfers, stats, match previews, or anything football related</p>
      </div>

      <div className="space-y-3 min-h-[200px] max-h-[60vh] overflow-y-auto">
        {messages.length === 0 && (
          <div className="bg-slate-800 rounded-lg p-6 text-center text-slate-400 text-sm">
            <p className="mb-3">Ask me anything about football. For example:</p>
            <div className="flex flex-wrap justify-center gap-2">
              {["Who is the top scorer in World Cup 2026?", "Arsenal latest transfer news", "Mbappe career stats", "La Liga standings 2026"].map((q) => (
                <button
                  key={q}
                  onClick={() => { setInput(q); }}
                  className={`${CHIP} ${CHIP_OFF} px-3 py-1.5 text-xs`}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg, i) => (
          <div key={i} className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[85%] rounded-lg p-3 ${
              msg.role === "user"
                ? "bg-[#F59E0B] border border-[#FF8C00] text-slate-100"
                : "bg-slate-900 border border-slate-700 text-slate-200"
            }`}>
              <div className="text-sm whitespace-pre-wrap">{msg.content}</div>
              {msg.sources && msg.sources.length > 0 && (
                <div className="mt-2 pt-2 border-t border-slate-700 space-y-1">
                  <div className="text-[10px] text-slate-400 font-mono">Sources:</div>
                  {msg.sources.map((s, si) => (
                    <a
                      key={si}
                      href={s.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="block cursor-pointer select-none truncate text-xs text-cyan-400 transition-all duration-200 hover:translate-x-1 hover:text-cyan-200"
                    >
                      {s.title}
                    </a>
                  ))}
                </div>
              )}
            </div>
          </div>
        ))}

        {loading && (
          <div className="flex justify-start">
            <div className="bg-slate-900 border border-slate-700 rounded-lg p-3 text-sm text-slate-400 animate-pulse font-mono">
              Searching the web...
            </div>
          </div>
        )}
      </div>

      <div className="flex gap-2">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") send(); }}
          placeholder="Ask anything about football..."
          className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-4 py-3 text-sm text-slate-100 outline-none focus:border-amber-400 font-mono"
          disabled={loading}
        />
        <button
          onClick={send}
          disabled={loading || !input.trim()}
          className={`${ACTION_AMBER} px-5 py-3 text-sm`}
        >
          Send
        </button>
      </div>
    </div>
  );
}

// --------------- BANKROLL TRACKER ---------------
function BankrollTracker() {
  const [data, setData] = useState<{
    balance: number; deposits: number; totalStaked: number; totalReturns: number;
    roi: number; profitLoss: number; totalBets: number; wonBets: number;
    entries: Array<{ id: number; type: string; amount: number; balance: number; description: string; createdAt: string }>;
  } | null>(null);
  const [amount, setAmount] = useState("");
  const [desc, setDesc] = useState("");
  const [type, setType] = useState("deposit");
  const [accountBalance, setAccountBalance] = useState("");
  const [loading, setLoading] = useState(true);
  const [authRequired, setAuthRequired] = useState(false);

  // Fetch-only: all state updates happen asynchronously in the promise chain
  // (initial `loading` already defaults to true).
  const load = useCallback(() => {
    fetch("/api/bankroll").then((r) => {
      if (r.status === 401) {
        setAuthRequired(true);
        setData(null);
        throw new Error("Authorization required");
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    }).then((d: typeof data) => setData(d)).catch(() => {}).finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading) return <LoadingGrid label="Loading bankroll..." />;
  if (authRequired) return <AuthRequiredNotice onRetry={() => { setLoading(true); setAuthRequired(false); load(); }} />;

  async function submit() {
    if (!amount || !desc) return;
    const num = parseFloat(amount);
    if (isNaN(num)) return;
    // Sign convention for the ledger. Only "deposit" and "win" increase the
    // balance; "withdraw" and "bet" reduce it. The previous version tested
    // only for "bet", so a withdrawal was sent to the API as a POSITIVE
    // amount and the balance went UP by the withdrawal — twice the error of
    // simply ignoring it.
    const SIGN: Record<string, 1 | -1> = {
      deposit: +1,
      win: +1,
      withdraw: -1,
      bet: -1,
    };
    const finalAmount = Math.abs(num) * (SIGN[type] ?? 1);
    try {
      await fetch("/api/bankroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type, amount: finalAmount, description: desc }),
      });
      setAmount(""); setDesc("");
    } catch { /* keep the form values so the user can retry */ }
    load();
  }

  async function setInitialBalance() {
    const num = parseFloat(accountBalance);
    if (isNaN(num) || num <= 0) return;
    try {
      await fetch("/api/bankroll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "deposit", amount: num, description: "My account balance" }),
      });
      setAccountBalance("");
    } catch { /* keep the form value so the user can retry */ }
    load();
  }

  if (data && data.entries.length === 0) {
    return (
      <div className="space-y-6">
        <div className="bg-slate-900 rounded-lg p-4">
          <h2 className="text-base font-bold text-white">Bankroll Tracker</h2>
          <p className="text-xs text-slate-400 mt-1">Enter your betting account balance to start tracking</p>
        </div>
        <div className="bg-slate-900 rounded-lg p-6">
          <div className="text-sm font-bold text-white mb-2">What is your current betting account balance?</div>
          <p className="text-xs text-slate-400 mb-4">Enter the total amount currently in your betting account.</p>
          <div className="flex gap-2 items-center">
            <span className="text-2xl font-bold text-amber-300 font-mono">$</span>
            <input value={accountBalance} onChange={e => setAccountBalance(e.target.value)}
              placeholder="e.g. 500" type="number" step="0.01"
              className="flex-1 rounded-lg border border-slate-700 bg-slate-800 px-4 py-3 text-xl text-white outline-none focus:border-amber-400 font-mono" />
            <button onClick={setInitialBalance}
              className={`${ACTION_AMBER} px-6 py-3 text-sm`}>
              Start Tracking
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Bankroll Tracker</h2>
        <p className="text-xs text-slate-400 mt-1">Track your betting account balance, bets, wins and ROI</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="bg-slate-900 rounded-lg p-3 text-center">
          <div className="text-xl font-extrabold font-mono text-amber-300">${(data?.balance ?? 0).toFixed(2)}</div>
          <div className="text-[10px] text-slate-400">Current Balance</div>
        </div>
        <div className="bg-slate-900 rounded-lg p-3 text-center">
          <div className={`text-xl font-extrabold font-mono ${(data?.profitLoss ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {(data?.profitLoss ?? 0) >= 0 ? "+" : ""}{(data?.profitLoss ?? 0).toFixed(2)}
          </div>
          <div className="text-[10px] text-slate-400">Profit / Loss</div>
        </div>
        <div className="bg-slate-900 rounded-lg p-3 text-center">
          <div className={`text-xl font-extrabold font-mono ${(data?.roi ?? 0) >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
            {(data?.roi ?? 0).toFixed(1)}%
          </div>
          <div className="text-[10px] text-slate-400">ROI</div>
        </div>
        <div className="bg-slate-900 rounded-lg p-3 text-center">
          <div className="text-xl font-extrabold font-mono text-white">{data?.totalBets ?? 0}</div>
          <div className="text-[10px] text-slate-400">Total Bets</div>
        </div>
      </div>

      <div className="bg-slate-900 rounded-lg p-4">
        <div className="text-xs text-slate-400 font-mono mb-2">RECORD TRANSACTION</div>
        <div className="flex flex-wrap gap-2 mb-3">
          {(["deposit", "bet", "win", "withdraw"] as const).map(t => {
            const on = t === "deposit" ? CHIP_ON_AMBER : t === "bet" ? CHIP_ON_CYAN : t === "win" ? CHIP_ON_EMERALD : CHIP_ON_VIOLET;
            return (
              <button key={t} onClick={() => setType(t)}
                className={`${CHIP} px-3 py-1.5 text-xs font-bold capitalize ${type === t ? on : CHIP_OFF}`}>
                {t === "deposit" ? "Deposit" : t === "bet" ? "Place Bet" : t === "win" ? "Bet Won" : "Withdraw"}
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <input value={amount} onChange={e => setAmount(e.target.value)} placeholder="Amount" type="number"
            className="w-28 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white outline-none focus:border-amber-400 font-mono" />
          <input value={desc} onChange={e => setDesc(e.target.value)}
            placeholder={type === "bet" ? "e.g. Arsenal Over 2.5 Goals" : "Description"}
            className="flex-1 min-w-[140px] rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white outline-none focus:border-amber-400" />
          <button onClick={submit} className={`${ACTION_AMBER} px-4 py-2 text-sm w-full sm:w-auto`}>Add</button>
        </div>
      </div>

      {data?.entries && data.entries.length > 0 && (
        <div>
          <div className="mb-2 inline-block bg-slate-900 rounded-lg px-3 py-1.5">
            <h3 className="text-sm font-bold text-white">Transaction History</h3>
          </div>
          <div className="bg-slate-900 rounded-lg divide-y divide-slate-700">
            {data.entries.map(e => (
              <div key={e.id} className="flex items-center justify-between px-4 py-2.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className={`rounded px-2 py-0.5 text-[10px] font-bold font-mono ${
                    e.type === "win" ? "bg-emerald-500/20 text-emerald-300" :
                    e.type === "bet" ? "bg-rose-500/20 text-rose-300" :
                    e.type === "deposit" ? "bg-amber-500/20 text-amber-300" :
                    "bg-slate-500/20 text-slate-300"
                  }`}>{e.type.toUpperCase()}</span>
                  <span className="text-slate-200">{e.description}</span>
                </div>
                <div className="text-right font-mono flex items-center gap-3">
                  <span className={e.amount >= 0 ? "text-emerald-300" : "text-rose-300"}>
                    {e.amount >= 0 ? "+" : ""}{e.amount.toFixed(2)}
                  </span>
                  <span className="text-slate-500">Balance: ${e.balance.toFixed(2)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// --------------- DAILY PICKS ---------------
interface DailyPicksData {
  date: string;
  totalMatches: number;
  sourceRejectedMatches?: number;
  message?: string;
  picks: Array<{
    match: string; league: string; date: string; homeLogo: string | null; awayLogo: string | null;
    top3: Array<{ name: string; selection: string; hitRate: number; reason: string }>;
    valueBets: Array<{ name: string; selection: string; edge: number; odds: number; kelly: number; provider: string }>;
  }>;
}

function DailyPicksPage() {
  const [data, setData] = useState<DailyPicksData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/daily-picks").then(r => r.json()).then((d: DailyPicksData) => setData(d)).catch(() => {}).finally(() => setLoading(false));
  }, []);

  if (loading) return <LoadingGrid label="Generating today's best picks across all leagues..." />;

  return (
    <div className="space-y-6">
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Daily Picks Report — {data?.date}</h2>
        <p className="text-xs text-slate-400 mt-1">{data?.totalMatches ?? 0} matches with betting-qualified picks across top leagues</p>
        {data?.sourceRejectedMatches ? (
          <p className="text-xs text-amber-300 mt-2">
            {data.sourceRejectedMatches} match(es) withheld because field-attributed xG/xGA/shots evidence was insufficient.
          </p>
        ) : null}
      </div>

      {data?.picks?.map((p, idx) => (
        <div key={idx} className="bg-slate-900 rounded-lg p-4">
          <div className="flex items-center gap-2 mb-3">
            {p.homeLogo && <Image src={p.homeLogo} alt="" width={20} height={20} className="object-contain" unoptimized />}
            <span className="text-sm font-bold text-white">{p.match}</span>
            <span className="text-[10px] text-slate-400 font-mono ml-auto">{p.league} | {p.date}</span>
          </div>

          <div className="text-[10px] text-slate-400 font-mono mb-1">TOP 3 PICKS</div>
          <div className="space-y-1 mb-3">
            {p.top3.map((pick, i) => (
              <div key={i} className="flex items-center gap-2 bg-slate-800 rounded px-3 py-2 text-xs">
                <span className="font-mono text-slate-500 w-4">{i+1}.</span>
                <span className="text-white flex-1">{pick.name}</span>
                <span className="rounded bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 font-mono font-bold text-emerald-300">{pick.selection}</span>
                <span className="font-mono text-emerald-300">{(pick.hitRate*100).toFixed(0)}%</span>
              </div>
            ))}
          </div>

          {p.valueBets.length > 0 && (
            <div>
              <div className="text-[10px] text-slate-400 font-mono mb-1">VALUE BETS</div>
              {p.valueBets.map((vb, i) => (
                <div key={i} className="flex items-center gap-2 bg-emerald-500/5 border border-emerald-500/15 rounded px-3 py-2 text-xs mb-1">
                  <span className="text-white flex-1">{vb.name} — {vb.selection}</span>
                  <span className="text-emerald-300 font-mono font-bold">+{(vb.edge*100).toFixed(1)}% edge</span>
                  <span className="text-right font-mono text-amber-300">{vb.odds.toFixed(2)}<span className="ml-1 block text-[9px] text-slate-500">{vb.provider}</span></span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}

      {(!data?.picks || data.picks.length === 0) && (
        <div className="bg-slate-900 rounded-lg p-10 text-center text-slate-400 text-sm font-mono">
          {data?.message ?? "No upcoming matches to analyse right now."}
        </div>
      )}
    </div>
  );
}

// --------------- ODDS CALCULATOR ---------------
interface OddsResult {
  decimal: number;
  american: number;
  fractional: string;
  impliedProbability: number;
  dutching?: {
    selections: Array<{ odds: number; stake: number; impliedProb: string }>;
    totalStake: number;
    guaranteedReturn: number;
    margin: string;
  };
}

function OddsCalculator() {
  const [input, setInput] = useState("");
  const [format, setFormat] = useState<"decimal"|"american"|"fractional"|"probability">("decimal");
  const [result, setResult] = useState<OddsResult | null>(null);
  const [dutchOdds, setDutchOdds] = useState("");
  const [dutchResult, setDutchResult] = useState<OddsResult["dutching"] | null>(null);

  async function convert() {
    if (!input.trim()) return;
    const params = new URLSearchParams();
    if (format === "decimal") params.set("decimal", input);
    else if (format === "american") params.set("american", input);
    else if (format === "fractional") params.set("fractional", input);
    else params.set("probability", input);
    try {
      const r = await fetch(`/api/odds-calc?${params}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as OddsResult;
      setResult(d);
    } catch {
      setResult(null);
    }
  }

  async function calcDutch() {
    if (!dutchOdds.trim()) return;
    try {
      const r = await fetch(`/api/odds-calc?decimal=1&dutch=${encodeURIComponent(dutchOdds)}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as OddsResult;
      setDutchResult(d.dutching ?? null);
    } catch {
      setDutchResult(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="bg-slate-900 rounded-lg p-4">
        <h2 className="text-base font-bold text-white">Odds Calculator</h2>
        <p className="text-xs text-slate-400 mt-1">Convert between formats, calculate implied probability, dutching</p>
      </div>

      <div className="bg-slate-900 rounded-lg p-4">
        <div className="text-xs text-slate-400 font-mono mb-2">ODDS CONVERTER</div>
        <div className="flex flex-wrap gap-2 mb-3">
          {(["decimal","american","fractional","probability"] as const).map(f => (
            <button key={f} onClick={() => setFormat(f)} className={`${CHIP} px-3 py-1 text-xs font-bold capitalize ${format===f?CHIP_ON_AMBER:CHIP_OFF}`}>{f}</button>
          ))}
        </div>
        <div className="flex gap-2">
          <input value={input} onChange={e => setInput(e.target.value)}
            placeholder={format === "decimal" ? "e.g. 2.50" : format === "american" ? "e.g. +150 or -200" : format === "fractional" ? "e.g. 3/2" : "e.g. 0.65"}
            onKeyDown={e => { if(e.key==="Enter") convert(); }}
            className="flex-1 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white outline-none focus:border-amber-400 font-mono" />
          <button onClick={convert} className={`${ACTION_AMBER} px-4 py-2 text-sm`}>Convert</button>
        </div>
        {result && (
          <div className="grid grid-cols-2 gap-2 mt-3 sm:grid-cols-4">
            <div className="bg-slate-800 rounded p-2 text-center">
              <div className="text-[10px] text-slate-400 font-mono">DECIMAL</div>
              <div className="font-mono font-bold text-amber-300">{result.decimal.toFixed(3)}</div>
            </div>
            <div className="bg-slate-800 rounded p-2 text-center">
              <div className="text-[10px] text-slate-400 font-mono">AMERICAN</div>
              <div className="font-mono font-bold text-white">{result.american > 0 ? "+" : ""}{result.american}</div>
            </div>
            <div className="bg-slate-800 rounded p-2 text-center">
              <div className="text-[10px] text-slate-400 font-mono">FRACTIONAL</div>
              <div className="font-mono font-bold text-white">{result.fractional}</div>
            </div>
            <div className="bg-slate-800 rounded p-2 text-center">
              <div className="text-[10px] text-slate-400 font-mono">PROBABILITY</div>
              <div className="font-mono font-bold text-emerald-300">{result.impliedProbability}%</div>
            </div>
          </div>
        )}
      </div>

      <div className="bg-slate-900 rounded-lg p-4">
        <div className="text-xs text-slate-400 font-mono mb-2">DUTCHING CALCULATOR</div>
        <p className="text-[10px] text-slate-400 mb-2">Enter decimal odds separated by commas (e.g. 2.50, 3.20, 4.00)</p>
        <div className="flex gap-2">
          <input value={dutchOdds} onChange={e => setDutchOdds(e.target.value)} placeholder="2.50, 3.20, 4.00"
            className="flex-1 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-white outline-none focus:border-amber-400 font-mono" />
          <button onClick={calcDutch} className={`${ACTION_AMBER} px-4 py-2 text-sm`}>Calculate</button>
        </div>
        {dutchResult && (
          <div className="mt-3">
            <div className="space-y-1 mb-2">
              {dutchResult.selections.map((s, i) => (
                <div key={i} className="flex flex-wrap items-center justify-between gap-y-1 bg-slate-800 rounded px-3 py-1.5 text-xs font-mono">
                  <span className="text-white">Selection {i+1}: <span className="text-amber-300">{s.odds.toFixed(2)}</span></span>
                  <span className="text-slate-300">Stake: <span className="text-emerald-300">${s.stake.toFixed(2)}</span></span>
                  <span className="text-slate-400">{s.impliedProb}</span>
                </div>
              ))}
            </div>
            <div className="flex flex-col sm:flex-row sm:justify-between gap-1 text-xs font-mono bg-emerald-500/10 border border-emerald-500/20 rounded px-3 py-2">
              <span className="text-slate-300">Total stake: ${dutchResult.totalStake}</span>
              <span className="text-emerald-300 font-bold">Indicative return if a listed selection wins: ${dutchResult.guaranteedReturn.toFixed(2)}</span>
              <span className="text-slate-400">Margin: {dutchResult.margin}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// --------------- ACCA PERF BLOCK ---------------
function AccaPerfBlock({ data }: { data: AccaStats }) {
  if (data.total === 0 && data.unverified === 0) return (
    <div className="bg-slate-900 rounded-lg p-6 text-center text-slate-400 text-sm font-mono">
      No records yet — slips appear here automatically after verification.
    </div>
  );
  return (
    <div className="space-y-3">
      {data.unverified > 0 && (
        <div role="status" className="rounded-lg border border-rose-400/20 bg-rose-400/5 px-3 py-2 text-xs text-rose-200">
          {data.unverified} slip(s) lack server-verified quote provenance or a settlement audit and are excluded from cash performance.
        </div>
      )}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
        {[
          { val: String(data.total),                                              label: "Verified Total", color: "text-amber-300" },
          { val: String(data.unverified),                                         label: "Unverified", color: data.unverified > 0 ? "text-rose-300" : "text-slate-400" },
          { val: String(data.won),                                                label: "Won",      color: "text-emerald-300" },
          { val: String(data.lost),                                               label: "Lost",     color: "text-rose-300" },
          { val: String(data.void),                                               label: "Void / Refunded", color: "text-slate-300" },
          { val: String(data.pending),                                            label: "Pending",  color: "text-amber-300" },
          { val: data.winRate === null ? "—" : `${data.winRate.toFixed(0)}%`,     label: "Win Rate", color: data.winRate === null ? "text-slate-400" : data.winRate >= 50 ? "text-emerald-300" : "text-rose-300" },
          { val: data.roi === null ? "—" : `${data.roi >= 0 ? "+" : ""}${data.roi.toFixed(1)}%`, label: "ROI", color: data.roi === null ? "text-slate-400" : data.roi >= 0 ? "text-emerald-300" : "text-rose-300" },
        ].map((c) => (
          <div key={c.label} className="bg-slate-900 rounded-lg p-2.5 text-center">
            <div className={`text-lg font-extrabold font-mono ${c.color}`}>{c.val}</div>
            <div className="text-[9px] text-slate-400">{c.label}</div>
          </div>
        ))}
      </div>
      {data.slips.length > 0 && (
        <div className="bg-slate-900 rounded-lg divide-y divide-slate-700">
          {data.slips.map(s => (
            <div key={s.id} className="flex items-center justify-between px-3 py-2 text-xs">
              <div>
                <span className="text-white font-medium truncate max-w-[200px] inline-block">{s.name}</span>
                  <span className="text-slate-400 ml-2 font-mono">{s.legs ? `${s.legs} legs` : ""}{s.odds ? ` · odds ${s.odds.toFixed(2)}` : ""}</span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-400 font-mono">
                    ${(s.stake ?? 10).toFixed(0)} → {s.status === "pending" ? `$${s.potentialReturn.toFixed(2)} quoted` : s.actualReturn === null ? "payout unavailable" : `$${s.actualReturn.toFixed(2)} returned`}
                  </span>
                  <span className={`rounded px-2 py-0.5 text-[10px] font-bold font-mono ${
                    s.status === "won" ? "bg-emerald-500/20 text-emerald-300" :
                    s.status === "lost" ? "bg-rose-500/20 text-rose-300" :
                    s.status === "void" ? "bg-slate-500/20 text-slate-300" :
                    "bg-amber-500/20 text-amber-300"
                  }`}>{s.status.toUpperCase()}</span>
                </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// --------------- VALUE BET ALERTS (Homepage) ---------------
function ValueAlerts() {
  const [alerts, setAlerts] = useState<Array<{
    match: string; league: string; market: string; selection: string;
    edge: number; odds: number; kelly: number; provider: string;
    homeLogo: string | null;
  }>>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/daily-picks")
      .then(r => r.json())
      .then((d: DailyPicksData) => {
        const values: typeof alerts = [];
        for (const pick of d.picks ?? []) {
          for (const vb of pick.valueBets ?? []) {
            if (vb.edge > 0.02) {
              values.push({
                match: pick.match, league: pick.league,
                market: vb.name, selection: vb.selection,
                edge: vb.edge, odds: vb.odds, kelly: vb.kelly, provider: vb.provider,
                homeLogo: pick.homeLogo,
              });
            }
          }
        }
        setAlerts(values.sort((a, b) => b.edge - a.edge).slice(0, 5));
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  if (loading || alerts.length === 0) return null;

  return (
    <div className="bg-slate-900 rounded-lg p-4">
      <div className="text-xs font-bold text-emerald-300 font-mono mb-3">VALUE BET ALERTS — Oracle Edge Over Bookmaker</div>
      <div className="space-y-2">
        {alerts.map((a, i) => (
          <div key={i} className="flex items-center gap-3 bg-emerald-500/5 border border-emerald-500/20 rounded-lg px-3 py-2">
            {a.homeLogo && <Image src={a.homeLogo} alt="" width={18} height={18} className="object-contain" unoptimized />}
            <div className="flex-1 min-w-0">
              <div className="text-sm text-white font-medium truncate">{a.match}</div>
              <div className="text-[10px] text-slate-400">{a.league} | {a.market} — {a.selection}</div>
            </div>
            <div className="text-right shrink-0">
              <div className="text-sm font-extrabold font-mono text-emerald-300">+{(a.edge * 100).toFixed(1)}%</div>
              <div className="text-[10px] text-slate-400 font-mono">{a.odds.toFixed(2)} · {a.provider}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
