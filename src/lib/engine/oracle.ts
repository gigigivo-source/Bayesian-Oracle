// Bayesian / Statistical Oracle Engine — Full 18-Family Market Generator
// Now with a multi-source real-data aggregator (form / H2H / xG / table
// positions / injuries / odds movement) feeding the shared selector, whose
// factor weights redistribute dynamically around unavailable data — real data
// only, never simulated values.
import type { FixtureLite, OddsInfo } from "@/lib/espn";
import type {
  EngineResult,
  Market,
  DeepStatsVector,
  MarketExplanation,
  MarketOddsAttempt,
  StatisticalSourceAttempt,
  ContextDataField,
  DeepStatsProvenance,
  DeepStatsValueKey,
  LambdaStatusDetail,
} from "./types";
import type { NullableLambdaSet } from "./lambdas";
import { calibratedWinProb, type MatchVolatility } from "./calibration";
import {
  selectTopPicks,
  isRankingExcluded,
  ALL_RANKING_MODES,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_CONFIDENCE_SKIP_THRESHOLD,
  DEFAULT_LOW_CONFIDENCE_PICK_COUNT,
  type TeamTableInfo,
  type RankingContext,
  type ImportanceContext,
  type TeamFormSignal,
  type TeamInjuryContext,
  type MarketVolatilityContext,
  type SourceQualityContext,
  type ConfidenceOptions,
  type ConfidencePolicy,
  type MatchConfidence,
  resolveRankingMode,
} from "./selector";
import { probRunOfAtLeast, probRunOfEither } from "./markets";
import { evidenceConfidence } from "./stats";
import type { RankingMode } from "./selector";
import { getStandings } from "../footballData";
import type { StatsFetchResult, StatsFieldSources } from "../data/aggregator";
import { fetchOracleStats as fetchOrchestratedStats, oracleSourcePriority, type OracleStatsFetchResult } from "../data/oracleStatsService";
import type { CanonicalFixtureFieldStates } from "../data/oracleContract";
import type { CanonicalMatchStats, StatKey } from "../data/types";
import {
  americanOddsFromDecimal,
  fetchRealMatchEnrichment,
  mergeMarketOdds,
  type RealMarketPrice,
} from "../data/matchEnrichment";
import { fetchMarketWingOdds, type MarketWingQuote, type MarketWingResult } from "../data/marketWing";
import { applyRealMarketPrices } from "./oracleOdds";

/** Optional league-table context used for match-importance (title race / relegation) detection. */
export interface TableContext {
  home?: TeamTableInfo;
  away?: TeamTableInfo;
}

/**
 * Oracle output = the standard EngineResult plus the match-level confidence
 * verdict produced by the selector's confidence gate (selector.ts, Step 8).
 *
 * `confidence` carries the selector's gate verdict. `lowConfidence` also flags
 * model-only league baselines and registry-ranking fallback, so consumers never
 * mistake those results for source-grounded betting approval.
 */
export type OracleResult = EngineResult & {
  confidence?:    MatchConfidence;
  lowConfidence?: boolean;
  /** Raw normalized odds movement and betting splits from the Market Wing feeds. */
  marketWing?:    MarketWingResult;
};

// ─── League statistical priors ────────────────────────────────────────────────
const LEAGUE_PRIORS: Record<string, {
  avgGoals: number; avgCorners: number; avgCards: number;
  avgShots: number; avgSot: number; avgFouls: number;
}> = {
  "eng.1":  { avgGoals: 2.65, avgCorners: 10.2, avgCards: 3.5, avgShots: 26.0, avgSot: 8.4, avgFouls: 20.5 },
  "esp.1":  { avgGoals: 2.55, avgCorners: 9.8,  avgCards: 4.1, avgShots: 25.0, avgSot: 8.0, avgFouls: 22.0 },
  "ita.1":  { avgGoals: 2.40, avgCorners: 9.5,  avgCards: 4.5, avgShots: 24.5, avgSot: 7.8, avgFouls: 23.5 },
  "ger.1":  { avgGoals: 2.95, avgCorners: 10.8, avgCards: 3.2, avgShots: 27.5, avgSot: 9.0, avgFouls: 19.0 },
  "fra.1":  { avgGoals: 2.50, avgCorners: 9.6,  avgCards: 4.0, avgShots: 24.0, avgSot: 7.9, avgFouls: 21.5 },
  "ned.1":  { avgGoals: 3.05, avgCorners: 10.5, avgCards: 3.4, avgShots: 27.0, avgSot: 9.2, avgFouls: 19.5 },
  "por.1":  { avgGoals: 2.55, avgCorners: 9.8,  avgCards: 4.2, avgShots: 24.8, avgSot: 8.1, avgFouls: 22.5 },
  "bel.1":  { avgGoals: 2.80, avgCorners: 10.1, avgCards: 3.3, avgShots: 26.5, avgSot: 8.6, avgFouls: 20.0 },
  "tur.1":  { avgGoals: 2.70, avgCorners: 9.7,  avgCards: 4.8, avgShots: 25.5, avgSot: 8.2, avgFouls: 24.0 },
  "bra.1":  { avgGoals: 2.45, avgCorners: 9.2,  avgCards: 4.0, avgShots: 24.0, avgSot: 7.6, avgFouls: 22.0 },
  "arg.1":  { avgGoals: 2.30, avgCorners: 8.9,  avgCards: 4.3, avgShots: 23.5, avgSot: 7.4, avgFouls: 23.0 },
  "mex.1":  { avgGoals: 2.60, avgCorners: 9.5,  avgCards: 3.9, avgShots: 25.0, avgSot: 8.0, avgFouls: 21.0 },
  "usa.1":  { avgGoals: 2.90, avgCorners: 10.0, avgCards: 3.2, avgShots: 27.0, avgSot: 8.8, avgFouls: 19.5 },
  "jpn.1":  { avgGoals: 2.45, avgCorners: 9.0,  avgCards: 3.0, avgShots: 24.0, avgSot: 7.5, avgFouls: 18.5 },
  "default":{ avgGoals: 2.60, avgCorners: 9.8,  avgCards: 3.8, avgShots: 25.5, avgSot: 8.2, avgFouls: 21.0 },
};

function getPrior(slug: string) {
  return LEAGUE_PRIORS[slug] ?? LEAGUE_PRIORS["default"];
}

/**
 * League factor for the match-explosion risk score (selector Part 1):
 *   1.1 — Bundesliga / MLS / Eredivisie (high-scoring, explosive leagues)
 *   0.9 — defensive leagues (prior avgGoals ≤ 2.45 — data-driven via LEAGUE_PRIORS)
 *   1.0 — everything else, including the remaining top-5 leagues
 * (Bundesliga is a top-5 league but is explicitly in the 1.1 bucket per spec.)
 */
function leagueExplosionFactor(slug: string): number {
  if (slug === "ger.1" || slug === "usa.1" || slug === "ned.1") return 1.1;
  if (getPrior(slug).avgGoals <= 2.45) return 0.9;
  return 1.0;
}

// ─── Multi-factor ranking context (fed into the shared selector) ─────────────
// Builds the optional enrichment the selector uses for its 12-factor composite.
// Anything unavailable here simply falls back to a neutral value in the
// selector and is logged as a data gap.

/** Parse an ESPN W/D/L form string (e.g. "WWDLW") into a lightweight form signal. */
function formSignalFromString(name: string, formStr: string | null | undefined): TeamFormSignal | null {
  if (!formStr) return null;
  let wins = 0, draws = 0, losses = 0, games = 0;
  for (const ch of formStr.toUpperCase()) {
    if (ch === "W") wins++;
    else if (ch === "D") draws++;
    else if (ch === "L") losses++;
    else continue;
    games++;
  }
  if (games === 0) return null;
  const points = wins * 3 + draws;
  // Goals for/against are not carried by the form string, so leave the GD
  // component neutral — momentum is captured via points-per-game only.
  return {
    teamName: name,
    games,
    gfAvg: 1.0,
    gaAvg: 1.0,
    points,
  };
}

/** Derive match-importance flags from the fixture's league name + status detail. */
function deriveImportance(fx: FixtureLite): ImportanceContext | null {
  const text = `${fx.leagueName} ${fx.statusDetail ?? ""}`.toLowerCase();
  const importance: ImportanceContext = {
    derby:      /derby|classico|cl[aá]sico|rivalry/i.test(text),
    knockout:   /final|semi.?final|quarter.?final|round of 16|knockout|elimination|play.?off/i.test(text),
    friendly:   /friendl|pre-season|preseason|exhibition|testimonial/i.test(text),
    titleRace:  false,
    relegation: false,
  };
  return importance.derby || importance.knockout || importance.friendly ? importance : null;
}

/** Normalise the aggregator's injuries field into the selector's injury context. */
function injuriesToContext(
  injuries: string[] | number | null | undefined,
): TeamInjuryContext | null {
  if (injuries == null) return null;
  if (Array.isArray(injuries)) {
    if (!injuries.length) return { dataAvailable: true, fullSquadAvailable: true, confirmedOut: [] };
    return { dataAvailable: true, startersOut: injuries.length, confirmedOut: injuries };
  }
  if (Number.isFinite(injuries)) {
    return injuries <= 0
      ? { dataAvailable: true, fullSquadAvailable: true, startersOut: 0 }
      : { dataAvailable: true, startersOut: Math.max(0, Math.round(injuries)) };
  }
  return null;
}

/** Normalise the aggregator's odds movement into the selector's volatility context. */
function oddsMovementToContext(
  movement: OddsMovement | null | undefined,
): MarketVolatilityContext | null {
  if (!movement || movement.opening == null || movement.current == null) return null;
  const opening = movement.opening, current = movement.current;
  if (opening <= 0 || current <= 0) return null;
  const movePct = Math.abs(current - opening) / opening * 100;   // opening→now move, real data
  const direction = movePct <= 2 ? "stable" : current < opening ? "shortening" : "drifting";
  return { dataAvailable: true, stable: direction === "stable", maxMovePctLast6h: movePct };
}

/** Build the ranking context for a fixture (everything the selector can use).
 *  Real enrichment from the multi-source aggregator wins; the fixture's own
 *  ESPN scoreboard fields (real data fetched by the caller) are the last
 *  resort; anything still missing stays null so the selector redistributes
 *  that factor's weight. */
function marketWingOutcome(value: string, fixture: FixtureLite): string | null {
  const compact = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["home", "1", "homewin"].includes(compact) || sameTeamName(value, fixture.home.name)) return "home";
  if (["draw", "x", "tie"].includes(compact)) return "draw";
  if (["away", "2", "awaywin"].includes(compact) || sameTeamName(value, fixture.away.name)) return "away";
  if (compact.startsWith("over") || compact === "o") return "over";
  if (compact.startsWith("under") || compact === "u") return "under";
  if (["yes", "true"].includes(compact)) return "yes";
  if (["no", "false"].includes(compact)) return "no";
  return compact || null;
}

function sameTeamName(first: string, second: string): boolean {
  const normalize = (value: string) => value.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|afc|sc|club|the)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
  const a = normalize(first);
  const b = normalize(second);
  return a.length > 2 && (a === b || a.includes(b) || b.includes(a));
}

function engineMarketWingTarget(
  market: Market,
  fixture: FixtureLite,
): { marketLabel: string; selection: string; line: number | null } | null {
  const text = market.name.toLowerCase();
  const selection = marketWingOutcome(market.selection, fixture);
  if (!selection) return null;
  if (/match result|match winner|moneyline|1x2/.test(text)) {
    return { marketLabel: "h2h", selection, line: null };
  }
  if (/both teams to score|\bbtts\b/.test(text)) {
    return { marketLabel: "btts", selection, line: null };
  }
  const lineText = market.name.match(/o\/u\s+(-?\d+(?:\.\d+)?)/i)?.[1];
  const line = lineText === undefined ? null : Number(lineText);
  if (/total goals/.test(text)) return { marketLabel: "totals", selection, line };
  if (/total corners/.test(text)) return { marketLabel: "corners", selection, line };
  if (/double chance/.test(text)) return { marketLabel: "double_chance", selection, line: null };
  if (/draw no bet/.test(text)) return { marketLabel: "draw_no_bet", selection, line: null };
  return null;
}

function marketWingMovementIsRecent(quote: MarketWingQuote, nowMs: number): boolean {
  const updatedAt = quote.updatedAt ? Date.parse(quote.updatedAt) : Number.NaN;
  if (!Number.isFinite(updatedAt) || updatedAt > nowMs + 60_000 || nowMs - updatedAt > 6 * 60 * 60_000) {
    return false;
  }
  if (quote.movementWindowHours !== null) {
    return quote.movementWindowHours > 0 && quote.movementWindowHours <= 6;
  }
  const openingAt = quote.openingAt ? Date.parse(quote.openingAt) : Number.NaN;
  return Number.isFinite(openingAt) && openingAt <= updatedAt && updatedAt - openingAt <= 6 * 60 * 60_000;
}

export function marketWingVolatilityForMarkets(
  marketWing: MarketWingResult | undefined,
  markets: readonly Market[],
  fixture: FixtureLite,
  nowMs = Date.now(),
): MarketVolatilityContext | null {
  if (!marketWing) return null;
  const recent = marketWing.quotes.filter((quote) =>
    quote.oddsDropPct !== null && Number.isFinite(quote.oddsDropPct) &&
    marketWingMovementIsRecent(quote, nowMs),
  );
  if (recent.length === 0) return null;

  const moveMap: Record<string, number> = {};
  for (const market of markets) {
    const target = engineMarketWingTarget(market, fixture);
    if (!target) continue;
    const quote = recent.find((candidate) => {
      if (candidate.marketLabel !== target.marketLabel) return false;
      if (marketWingOutcome(candidate.selection, fixture) !== target.selection) return false;
      if (target.line === null) return candidate.line === null;
      return candidate.line !== null && Math.abs(candidate.line - target.line) < 0.001;
    });
    if (!quote || quote.oddsDropPct === null) continue;
    moveMap[market.id] = Math.abs(quote.oddsDropPct);
    moveMap[market.name] = Math.abs(quote.oddsDropPct);
  }

  const maxMovePct = Math.max(...recent.map((quote) => Math.abs(quote.oddsDropPct ?? 0)));
  return {
    dataAvailable: true,
    stable: maxMovePct <= 5,
    maxMovePctLast6h: maxMovePct,
    marketMovePctLast6h: moveMap,
  };
}

function buildRankingContext(
  fx: FixtureLite,
  enrichment?: EnrichmentOutcome | null,
  marketWing?: MarketWingResult,
  markets: readonly Market[] = [],
): RankingContext {
  const ext = enrichment?.data ?? null;
  const homeForm = formSignalFromString(fx.home.name, ext?.formHome?.join("") ?? fx.home.form);
  const awayForm = formSignalFromString(fx.away.name, ext?.formAway?.join("") ?? fx.away.form);
  const h2h = ext?.h2h ?? null;
  const homeInjuries = injuriesToContext(ext?.injuriesHome);
  const awayInjuries = injuriesToContext(ext?.injuriesAway);
  const volatility = marketWingVolatilityForMarkets(marketWing, markets, fx) ??
    oddsMovementToContext(ext?.oddsMovement);
  return {
    homeForm,
    awayForm,
    tactical: {
      neutralSite:   fx.neutralSite,
      homeFormation: ext?.homeFormation ?? null,
      awayFormation: ext?.awayFormation ?? null,
      h2hGames:      h2h?.length ?? 0,
      h2hGoalsAvg:   null,
      h2hResults:    h2h,
    },
    importance: deriveImportance(fx),
    leagueSlug: fx.leagueSlug,
    odds:       fx.odds ?? null,
    injury:     homeInjuries || awayInjuries ? { home: homeInjuries, away: awayInjuries } : null,
    marketVolatility: volatility,
    weather:    null,   // no real weather source integrated — stays null (weight redistributed)
  };
}
// ─────────────────────────────────────────────────────────────────────────────
// MULTI-SOURCE REAL-DATA AGGREGATOR (Part 1)
//
// Guarantees REAL enrichment data (form, H2H, xG, table positions, injuries,
// odds movement) is always available to rank the full market registry, without
// ever using simulated values. Sources are tried in a strict priority order;
// each has its own normaliser into the unified ExternalMatchData shape, a
// 60-second source bound, a 5-minute cooldown on HTTP 429, immediate skip on
// 404/5xx, partial results are kept (first-wins per field by priority), and
// successful responses are cached per fixture for 2 hours.
//
// If EVERY context source fails, this mesh returns null; the independent
// canonical stats and odds meshes still run. The Oracle only marks a fixture
// unrankable when both context and canonical stats provide no usable field.
// Unavailable fields stay null and selector weights redistribute around them.
// ─────────────────────────────────────────────────────────────────────────────

/** Unified, source-agnostic enrichment payload. Every field is REAL data from
 *  a source normaliser, or null when no source could provide it — never a
 *  default/simulated stand-in. */
export interface ExternalMatchData {
  /** Recent results of the home team, oldest→newest (e.g. ["W","W","D","L","W"]). */
  formHome:                string[] | null;
  /** Recent results of the away team. */
  formAway:                string[] | null;
  /** Historical head-to-head results from the perspective of the CURRENT
   *  fixture's home team ("HomeWin" = current home team won that meeting). */
  h2h:                     Array<"HomeWin" | "Draw" | "AwayWin"> | null;
  /** Real expected-goals for the home team (null when no source provides xG). */
  homeXG:                  number | null;
  /** Real expected-goals for the away team. */
  awayXG:                  number | null;
  /** Average goals scored by the home team across its last 5 finished matches
   *  (computed from real scores — null when no source carried them). */
  homeAvgGoalsLast5:       number | null;
  /** Average goals scored by the away team across its last 5 finished matches. */
  awayAvgGoalsLast5:       number | null;
  /** Current league-table position of the home team (1..leagueSize). */
  leagueTablePositionHome: number | null;
  /** Current league-table position of the away team. */
  leagueTablePositionAway: number | null;
  /** Key absentees for the home team — player names, or a count. */
  injuriesHome:            string[] | number | null;
  /** Key absentees for the away team — player names, or a count. */
  injuriesAway:            string[] | number | null;
  /** Odds movement (optional) — opening vs current, when a source exposes both. */
  oddsMovement:            OddsMovement | null;
  // Optional extras beyond the required contract — still real-or-null:
  /** Confirmed formation of the home team (e.g. "4-3-3"). */
  homeFormation:           string | null;
  /** Confirmed formation of the away team. */
  awayFormation:           string | null;
}

/** Optional odds-movement block. */
export interface OddsMovement {
  opening:    number | null;
  current:    number | null;
  direction:  "shortening" | "drifting" | "stable" | null;
}

/** All registered source ids, in the fixed PRIORITY order. */
export type SourceId =
  | "ESPN"
  | "StatsBomb"
  | "SportScore"
  | "OpenLigaDB"
  | "PremierLeagueOfficial"
  | "LaLigaOfficial"
  | "SerieAOfficial"
  | "TheSportsDB"
  | "ApiFootball"
  | "FBref"
  | "FootyStats"
  | "WhoScored";

export const SOURCE_PRIORITY: SourceId[] = [
  "ESPN",               // current primary — site summary endpoint (form, H2H, formations, odds)
  "StatsBomb",          // registered; no integration yet → skipped until later
  "SportScore",         // https://sportscore.com — public, CORS-open, no API key
  "OpenLigaDB",         // https://api.openligadb.de — no key, German football
  "PremierLeagueOfficial", // footballapi.premierleague.com — public JSON, no key
  "LaLigaOfficial",     // registered; no integration yet → skipped until later
  "SerieAOfficial",     // legaseriea.it public classification JSON — no auth
  "TheSportsDB",        // free tier key (default test key, overridable via env)
  "ApiFootball",        // api-sports.io free tier (requires key via env)
  "FBref",              // via sportsdata-mcp — not integrated here yet
  "FootyStats",         // via sportsdata-mcp — not integrated here yet
  "WhoScored",          // via sportsdata-mcp — not integrated here yet
];

/** Sources registered in the priority list but without a live integration in
 *  this repo yet. They are skipped (and logged once) until an integration is
 *  added — never silently substituted with fabricated data. */
const NOT_INTEGRATED: Partial<Record<SourceId, string>> = {
  StatsBomb:      "no StatsBomb integration in this repo yet — skip until later",
  LaLigaOfficial: "no LaLiga official-API integration found in this repo (no public key/endpoint wired) — skip until later",
  FBref:          "FBref via sportsdata-mcp not available in this repo yet",
  FootyStats:     "FootyStats via sportsdata-mcp not available in this repo yet",
  WhoScored:      "WhoScored via sportsdata-mcp not available in this repo yet",
};

/** League → covering sources (unordered; always re-sorted by SOURCE_PRIORITY).
 *  Sources that do not cover a league are skipped for it. Leagues absent from
 *  this map try ALL sources in priority order. */
const LEAGUE_SOURCE_SETS: Record<string, ReadonlySet<SourceId>> = {
  "eng.1": new Set(["ESPN", "SportScore", "PremierLeagueOfficial", "TheSportsDB", "ApiFootball"]),
  "eng.2": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "eng.3": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "esp.1": new Set(["ESPN", "SportScore", "TheSportsDB", "ApiFootball"]), // + LaLigaOfficial once integrated
  "esp.2": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "ita.1": new Set(["ESPN", "SportScore", "SerieAOfficial", "TheSportsDB", "ApiFootball"]),
  "ita.2": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "ger.1": new Set(["ESPN", "SportScore", "OpenLigaDB", "TheSportsDB", "ApiFootball"]),
  "ger.2": new Set(["ESPN", "OpenLigaDB", "TheSportsDB"]),
  "ger.3": new Set(["ESPN", "OpenLigaDB"]),
  "fra.1": new Set(["ESPN", "SportScore", "TheSportsDB", "ApiFootball"]),
  "fra.2": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "ned.1": new Set(["ESPN", "SportScore", "TheSportsDB", "ApiFootball"]),
  "por.1": new Set(["ESPN", "SportScore", "TheSportsDB", "ApiFootball"]),
  "bel.1": new Set(["ESPN", "SportScore", "TheSportsDB", "ApiFootball"]),
  "tur.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "bra.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "arg.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "mex.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "usa.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
  "jpn.1": new Set(["ESPN", "TheSportsDB", "ApiFootball"]),
};

/** Ordered source list for a league (mapped set ∩ priority order, or all). */
function sourcesForLeague(slug: string): SourceId[] {
  const set = LEAGUE_SOURCE_SETS[slug];
  if (!set) return [...SOURCE_PRIORITY];
  return SOURCE_PRIORITY.filter((s) => set.has(s));
}

// ─── League-specific slug/id maps for the external providers ────────────────

/** ESPN slug → SportScore competition slug (https://sportscore.com). */
const SPORTSCORE_COMPETITIONS: Record<string, string> = {
  "eng.1": "premier-league",
  "esp.1": "la-liga",
  "ita.1": "serie-a",
  "ger.1": "bundesliga",
  "fra.1": "ligue-1",
  "ned.1": "eredivisie",
  "por.1": "liga-portugal",
};

/** ESPN slug → OpenLigaDB league shortcut (German football only). */
const OPENLIGADB_SHORTCUTS: Record<string, string> = {
  "ger.1": "bl1",
  "ger.2": "bl2",
  "ger.3": "bl3",
};

/** ESPN slug → TheSportsDB league id (free tier). */
const TSDB_LEAGUE_IDS: Record<string, string> = {
  "eng.1": "4328",
  "esp.1": "4335",
  "ita.1": "4332",
  "ger.1": "4331",
  "fra.1": "4334",
  "ned.1": "4336",
  "por.1": "4344",
};

// ─── Config (env-overridable for tests / future migrations) ──────────────────

const SOURCE_TIMEOUT_MS        = 60_000;               // hard 60-second per-source budget
const RATE_LIMIT_COOLDOWN_MS   = 5 * 60_000;           // 429 → unavailable for 5 minutes
const ENRICHMENT_CACHE_TTL_MS  = 2 * 60 * 60_000;      // 2-hour cache TTL

const env = (name: string): string => (process.env[name] ?? "").trim();

const ESPN_SUMMARY_BASE    = () => env("ESPN_SUMMARY_BASE")    || "https://site.api.espn.com/apis/site/v2/sports/soccer";
const SPORTSCORE_BASE      = () => env("SPORTSCORE_BASE")      || "https://sportscore.com";
const OPENLIGADB_BASE      = () => env("OPENLIGADB_BASE")      || "https://api.openligadb.de";
const PL_API_BASE          = () => env("PREMIERLEAGUE_API_BASE") || "https://footballapi.premierleague.com";
const SERIEA_API_BASE      = () => env("SERIEA_API_BASE")      || "https://www.legaseriea.it";
const TSDB_BASE            = () => env("THESPORTSDB_BASE")     || "https://www.thesportsdb.com";
const TSDB_KEY             = () => env("THESPORTSDB_KEY")      || "3";  // free public test key (repo convention)
const API_FOOTBALL_BASE    = () => env("API_FOOTBALL_BASE")    || "https://v3.football.api-sports.io";
const API_FOOTBALL_KEY     = () => env("API_FOOTBALL_KEY")     || env("FOOTBALL_API_KEY");

/** Test/debug hook — comma-separated source ids to force-skip, e.g.
 *  ORACLE_BLOCK_SOURCES=ESPN to simulate ESPN being down. */
const BLOCKED_SOURCES = (): Set<SourceId> =>
  new Set(
    env("ORACLE_BLOCK_SOURCES")
      .split(",")
      .map((s) => s.trim())
      .filter((s): s is SourceId => SOURCE_PRIORITY.includes(s as SourceId)),
  );

// ─── HTTP layer: single-attempt fetch with hard timeout ──────────────────────
// No retries here — the fallback for a failed source is the NEXT source.

type FetchOutcome =
  | { status: "ok"; data: unknown }
  | { status: "timeout" }
  | { status: "rate-limited" }        // 429 → 5-minute cooldown
  | { status: "not-found" }           // 404 → skip immediately
  | { status: "server-error"; httpStatus: number } // 5xx → skip immediately
  | { status: "http-error"; httpStatus: number }   // other 4xx → skip
  | { status: "network-error"; message: string }
  | { status: "invalid-json" };

async function fetchSourceJson(
  url:       string,
  deadline:  number,
  headers: Record<string, string> = {},
): Promise<FetchOutcome> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { status: "timeout" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(SOURCE_TIMEOUT_MS, remaining));
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; GigiGivo/1.0)",
        Accept:       "application/json",
        ...headers,
      },
      signal: controller.signal,
      cache: "no-store",
    });
    if (res.status === 429) return { status: "rate-limited" };
    if (res.status === 404) return { status: "not-found" };
    if (res.status >= 500) return { status: "server-error", httpStatus: res.status };
    if (!res.ok)            return { status: "http-error", httpStatus: res.status };
    try {
      return { status: "ok", data: await res.json() };
    } catch {
      return { status: "invalid-json" };
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return { status: "timeout" };
    return { status: "network-error", message: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

// ─── 429 cooldowns + 2-hour response cache (in-memory, per server instance) ──

const sourceCooldowns = new Map<SourceId, number>();

function isCoolingDown(source: SourceId, now = Date.now()): boolean {
  const until = sourceCooldowns.get(source);
  return until !== undefined && until > now;
}

function setCooldown(source: SourceId, ms = RATE_LIMIT_COOLDOWN_MS): void {
  sourceCooldowns.set(source, Date.now() + ms);
}

interface CacheEntry {
  at:      number;                    // fetch time
  outcome: EnrichmentOutcome;         // successful merged payload only
}
const enrichmentCache = new Map<string, CacheEntry>();

// ─── Defensive parsing helpers (no `any`: unknown + narrowing) ───────────────

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function asNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v.replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  return null;
}
function getPath(root: unknown, path: string): unknown {
  let node: unknown = root;
  for (const key of path.split(".")) {
    const rec = asRecord(node);
    if (!rec) return null;
    node = rec[key];
  }
  return node ?? null;
}

/** Loose team-name matching across providers ("Bayern München" ≈ "FC Bayern Munich"). */
function namesLooselyMatch(a: string, b: string): boolean {
  const norm = (s: string) =>
    s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]/g, "");
  const stop = new Set(["fc", "cf", "afc", "sc", "ac", "as", "sv", "vfl", "vfb", "tsg", "club", "de", "the", "and", "1", "04", "05", "1846", "1899", "calcio"]);
  const words = (s: string) =>
    s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9\s]/g, "").split(/\s+/)
      .filter((w) => w.length > 2 && !stop.has(w));
  const A = norm(a), B = norm(b);
  if (!A || !B) return false;
  if (A === B || A.includes(B) || B.includes(A)) return true;
  const wa = words(a), wb = words(b);
  return wa.length > 0 && wb.length > 0 && wa.some((w) => wb.includes(w));
}

/** "WWDLW" (or "W W D L W") → ["W","W","D","L","W"]; null when no letters. */
function formLettersFromString(s: string | null | undefined): string[] | null {
  if (!s) return null;
  const letters = s.toUpperCase().replace(/[^WDL]/g, "").split("");
  return letters.length ? letters : null;
}

/** Average goals scored by a team across its last 5 finished matches — computed
 *  from REAL scores collected by the enrichment fetchers (null when no source
 *  carried scores for this team). Feeds the selector's match-explosion risk
 *  score (Part 1). Matches must be chronological (oldest → newest). */
function avgGoalsLast5(
  team: string,
  matches: Array<{ home: string; away: string; hs: number; as: number }>,
): number | null {
  const own = matches
    .filter((m) => namesLooselyMatch(m.home, team) || namesLooselyMatch(m.away, team))
    .slice(-5);
  if (!own.length) return null;
  const sum = own.reduce((acc, m) => {
    const isHome = namesLooselyMatch(m.home, team);
    return acc + (isHome ? m.hs : m.as);
  }, 0);
  return Number((sum / own.length).toFixed(2));
}

/** Average goals scored by a team across the last-5 entry of the ESPN summary
 *  payload (scores keyed by ESPN team id — real scores, null when absent). */
function espnAvgGoalsLast5(entry: unknown): number | null {
  const rec = asRecord(entry);
  const teamId = asString(getPath(rec, "team.id"));
  if (!teamId) return null;
  const scores: number[] = [];
  for (const e of asArray(rec?.events)) {
    const ev = asRecord(e);
    if (!ev) continue;
    const homeId = asString(ev.homeTeamId);
    const awayId = asString(ev.awayTeamId);
    if (homeId !== teamId && awayId !== teamId) continue; // event not involving this team
    const hs = asNumber(ev.homeTeamScore);
    const as = asNumber(ev.awayTeamScore);
    if (hs === null || as === null) continue;
    scores.push(homeId === teamId ? hs : as);
  }
  if (!scores.length) return null;
  return Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2));
}

function kebabCaseName(name: string): string {
  return name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Map one historical meeting onto the unified h2h vocabulary, from the
 *  perspective of the CURRENT fixture's home team. */
function h2hResultFor(
  fxHome: string, fxAway: string,
  histHome: string, histAway: string,
  homeScore: number, awayScore: number,
): "HomeWin" | "Draw" | "AwayWin" | null {
  if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) return null;
  const homeIsHistHome = namesLooselyMatch(fxHome, histHome) && namesLooselyMatch(fxAway, histAway);
  const homeIsHistAway = namesLooselyMatch(fxHome, histAway) && namesLooselyMatch(fxAway, histHome);
  if (!homeIsHistHome && !homeIsHistAway) return null;
  if (homeScore === awayScore) return "Draw";
  const homeWon = homeIsHistHome ? homeScore > awayScore : awayScore > homeScore;
  return homeWon ? "HomeWin" : "AwayWin";
}

const POS_KEYS = ["position", "pos", "rank", "intRank", "posizione", "platz", "place", "row"];
const TEAM_KEYS = ["team", "teamName", "strTeam", "squadra", "club", "nome", "name"];

interface TableRow { position: number; teamName: string; }

function rowPosition(rec: Record<string, unknown>): number | null {
  for (const key of POS_KEYS) {
    const n = asNumber(rec[key]);
    if (n !== null && n > 0 && n < 60) return n;
  }
  return null;
}
function rowTeamName(rec: Record<string, unknown>): string | null {
  for (const key of TEAM_KEYS) {
    const v = rec[key];
    const nested = asRecord(v);
    if (nested) {
      const n = asString(nested.name) ?? asString(nested.shortName) ?? asString(nested.strTeam) ?? asString(nested.displayName);
      if (n) return n;
    } else {
      const n = asString(v);
      if (n) return n;
    }
  }
  return null;
}

/** Depth-bounded walker that finds league-table rows in arbitrary JSON
 *  (different providers nest them differently). */
function extractTableRows(root: unknown, depth = 0): TableRow[] {
  if (depth > 5) return [];
  const out: TableRow[] = [];
  if (Array.isArray(root)) {
    const rows: TableRow[] = [];
    for (const item of root) {
      const rec = asRecord(item);
      const position = rec ? rowPosition(rec) : null;
      const teamName = rec ? rowTeamName(rec) : null;
      if (position !== null && teamName !== null) rows.push({ position, teamName });
    }
    if (rows.length >= 6) return rows; // a real table, not a coincidence
    for (const item of root) out.push(...extractTableRows(item, depth + 1));
    return out;
  }
  const rec = asRecord(root);
  if (rec) {
    for (const value of Object.values(rec)) out.push(...extractTableRows(value, depth + 1));
  }
  return out;
}

interface FormEntry { teamName: string; letters: string[]; }

const FORM_KEYS = ["form", "formSummary", "formData", "currentForm", "recentForm", "strForm", "formGuide"];

/** Depth-bounded walker that finds per-team W/D/L form strings in arbitrary JSON. */
function extractFormEntries(root: unknown, depth = 0): FormEntry[] {
  if (depth > 5) return [];
  const out: FormEntry[] = [];
  if (Array.isArray(root)) {
    const entries: FormEntry[] = [];
    for (const item of root) {
      const rec = asRecord(item);
      if (!rec) continue;
      const teamName = rowTeamName(rec);
      if (!teamName) continue;
      for (const key of FORM_KEYS) {
        const letters = formLettersFromString(asString(rec[key]));
        if (letters && letters.length >= 3) { entries.push({ teamName, letters }); break; }
      }
    }
    if (entries.length >= 6) return entries;
    for (const item of root) out.push(...extractFormEntries(item, depth + 1));
    return out;
  }
  const rec = asRecord(root);
  if (rec) {
    for (const value of Object.values(rec)) out.push(...extractFormEntries(value, depth + 1));
  }
  return out;
}

/** Find a team's position from extracted table rows (fuzzy name match). */
function positionForTeam(rows: TableRow[], teamName: string): number | null {
  const direct = rows.find((r) => namesLooselyMatch(r.teamName, teamName));
  if (direct) return direct.position;
  return null;
}

// ─── Per-source fetchers + normalisers ───────────────────────────────────────
// Each fetcher returns a PARTIAL ExternalMatchData (only fields it actually
// obtained from real data — never invented), a `skip` note, or nothing thrown.
// All requests share the source's 60-second deadline. Hard HTTP failures are
// propagated via `status`/`hardStatus` so the orchestrator can classify the
// attempt (and arm the 429 cooldown) accurately.

type FetchHardStatus =
  | "timeout" | "rate-limited" | "not-found" | "server-error"
  | "http-error" | "network-error" | "invalid-json";

type SourceFetch =
  | { partial: Partial<ExternalMatchData>; note?: string; hardStatus?: FetchHardStatus }
  | { skip: string; status?: FetchHardStatus };

type SourceFetcher = (fx: FixtureLite, deadline: number) => Promise<SourceFetch>;

/** Records the first hard sub-request failure; 429 always wins. */
function hardStatusTracker(): {
  note: (status: FetchOutcome["status"]) => void;
  get: () => FetchHardStatus | undefined;
} {
  let hard: FetchHardStatus | undefined;
  return {
    note: (status) => {
      if (status === "ok") return;
      if (status === "rate-limited" || !hard) hard = status;
    },
    get: () => hard,
  };
}

// ── Source 1: ESPN (site summary — form, H2H, formations) ───────────────────
async function fetchEspn(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  const out = await fetchSourceJson(
    `${ESPN_SUMMARY_BASE()}/${fx.leagueSlug}/summary?event=${encodeURIComponent(fx.id)}`,
    deadline,
  );
  if (out.status !== "ok") {
    return { skip: `summary fetch ${out.status}`, status: out.status };
  }
  const root = asRecord(out.data);
  if (!root) return { skip: "summary payload not an object" };

  const partial: Partial<ExternalMatchData> = {};

  // Form — lastFiveGames[0] = home, [1] = away (matches ../espn.ts fetchSummary).
  const lastFive = asArray(root.lastFiveGames);
  const formEntry = (idx: number, fallback: string | null | undefined): string[] | null => {
    const entry = asRecord(lastFive[idx]);
    const events = asArray(entry?.events);
    const letters: string[] = [];
    for (const e of events) {
      const rec = asRecord(e);
      const r = asString(rec?.gameResult)?.toUpperCase();
      if (r === "W" || r === "D" || r === "L") letters.push(r);
    }
    return letters.length ? letters : formLettersFromString(fallback);
  };
  partial.formHome = formEntry(0, fx.home.form);
  partial.formAway = formEntry(1, fx.away.form);

  // Last-5 scoring averages (real scores from the summary payload) — feeds the
  // match-explosion risk score (Part 1).
  partial.homeAvgGoalsLast5 = espnAvgGoalsLast5(lastFive[0]);
  partial.awayAvgGoalsLast5 = espnAvgGoalsLast5(lastFive[1]);

  // H2H — from the perspective of the current fixture's home team.
  const h2h: Array<"HomeWin" | "Draw" | "AwayWin"> = [];
  for (const block of asArray(root.headToHeadGames)) {
    for (const ev of asArray(asRecord(block)?.events)) {
      const rec = asRecord(ev);
      const histHome = asString(getPath(rec, "homeTeam.displayName")) ?? "";
      const histAway = asString(getPath(rec, "awayTeam.displayName")) ?? "";
      const hs = asNumber(rec?.homeTeamScore);
      const as = asNumber(rec?.awayTeamScore);
      const result = h2hResultFor(fx.home.name, fx.away.name, histHome, histAway, hs ?? NaN, as ?? NaN);
      if (result) h2h.push(result);
    }
  }
  partial.h2h = h2h.length ? h2h : null;

  // Formations — rosters[] with homeAway + formation.
  for (const r of asArray(root.rosters)) {
    const rec = asRecord(r);
    const side = asString(rec?.homeAway);
    const formation = asString(rec?.formation);
    if (!formation) continue;
    if (side === "home") partial.homeFormation = formation;
    if (side === "away") partial.awayFormation = formation;
  }

  // ESPN's summary exposes current odds only (no opening line) → oddsMovement stays null.
  partial.oddsMovement = null;
  partial.homeXG = null;
  partial.awayXG = null;
  partial.injuriesHome = null;
  partial.injuriesAway = null;

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "summary payload had no usable fields" };
  return { partial };
}

// ── Source 3: SportScore (public widget API — standings, team fixtures) ──────
async function fetchSportScore(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  const headers: Record<string, string> = {};
  const key = env("SPORTSCORE_API_KEY");
  if (key) headers.Authorization = `Bearer ${key}`; // optional — the public API needs no key
  const base = SPORTSCORE_BASE();
  const competition = SPORTSCORE_COMPETITIONS[fx.leagueSlug];
  const hard = hardStatusTracker();

  // 1) Standings → positions (+ exact team slugs for the fixture endpoint).
  let rows: TableRow[] = [];
  let homeSlug: string | null = null;
  let awaySlug: string | null = null;
  if (competition) {
    const standings = await fetchSourceJson(
      `${base}/api/widget/standings/?sport=football&slug=${encodeURIComponent(competition)}`,
      deadline, headers,
    );
    hard.note(standings.status);
    if (hard.get() === "rate-limited") return { skip: "standings rate-limited", status: "rate-limited" };
    if (standings.status === "ok") {
      rows = extractTableRows(standings.data);
      // SportScore rows carry an exact team_slug next to pos/team.
      const slugRows = extractSportScoreSlugRows(standings.data);
      homeSlug = slugRows.find((r) => namesLooselyMatch(r.teamName, fx.home.name))?.slug ?? null;
      awaySlug = slugRows.find((r) => namesLooselyMatch(r.teamName, fx.away.name))?.slug ?? null;
    }
  }
  // No exact slugs (unmapped league / standings failed) → kebab-case fallback.
  homeSlug ??= kebabCaseName(fx.home.name);
  awaySlug ??= kebabCaseName(fx.away.name);

  // 2) Recent team fixtures → form (+ H2H when the two teams met recently).
  interface PastMatch { home: string; away: string; hs: number; as: number; time: string }
  const teamMatches = async (slug: string, teamName: string): Promise<PastMatch[]> => {
    const res = await fetchSourceJson(
      `${base}/api/widget/team/?sport=football&slug=${encodeURIComponent(slug)}&limit=30`,
      deadline, headers,
    );
    hard.note(res.status);
    if (res.status !== "ok") return [];
    // Validate the resolved team is the fixture's team (slugs can collide —
    // e.g. "bayern-munich" resolves to "Bayern Munich Legends").
    const resolved = asString(getPath(res.data, "team.name"));
    if (resolved && !namesLooselyMatch(resolved, teamName)) return [];
    const matches = asArray(asRecord(res.data)?.matches);
    const parsed: PastMatch[] = [];
    for (const m of matches) {
      const rec = asRecord(m);
      if (!rec) continue;
      const hs = asNumber(rec.home_score);
      const as = asNumber(rec.away_score);
      if (asString(rec.status) !== "finished" || hs === null || as === null) continue;
      parsed.push({
        home: asString(rec.home) ?? "",
        away: asString(rec.away) ?? "",
        hs, as,
        time: asString(rec.time) ?? "",
      });
    }
    return parsed.sort((x, y) => (x.time < y.time ? -1 : 1));   // chronological
  };
  const formOf = (team: string, matches: PastMatch[]): string[] | null => {
    const own = matches.filter((m) => namesLooselyMatch(m.home, team) || namesLooselyMatch(m.away, team)).slice(-5);
    if (!own.length) return null;
    return own.map((m) => {
      const isHome = namesLooselyMatch(m.home, team);
      const sf = isHome ? m.hs : m.as;
      const sa = isHome ? m.as : m.hs;
      return sf > sa ? "W" : sf < sa ? "L" : "D";
    });
  };

  const [homeFormMatches, awayFormMatches] = await Promise.all([
    teamMatches(homeSlug, fx.home.name),
    teamMatches(awaySlug, fx.away.name),
  ]);
  if (hard.get() === "rate-limited") return { skip: "team fixtures rate-limited", status: "rate-limited" };

  const partial: Partial<ExternalMatchData> = {};
  if (rows.length) {
    partial.leagueTablePositionHome = positionForTeam(rows, fx.home.name);
    partial.leagueTablePositionAway = positionForTeam(rows, fx.away.name);
  }
  if (homeFormMatches.length) {
    partial.formHome = formOf(fx.home.name, homeFormMatches);
    partial.homeAvgGoalsLast5 = avgGoalsLast5(fx.home.name, homeFormMatches);
    const meetings = homeFormMatches.filter(
      (m) => (namesLooselyMatch(m.home, fx.home.name) && namesLooselyMatch(m.away, fx.away.name)) ||
              (namesLooselyMatch(m.home, fx.away.name) && namesLooselyMatch(m.away, fx.home.name)),
    ).slice(-5);
    partial.h2h = meetings.length
      ? meetings.map((m) => h2hResultFor(fx.home.name, fx.away.name, m.home, m.away, m.hs, m.as)).filter((r): r is "HomeWin" | "Draw" | "AwayWin" => r !== null)
      : null;
  }
  if (awayFormMatches.length) {
    partial.formAway = formOf(fx.away.name, awayFormMatches);
    partial.awayAvgGoalsLast5 = avgGoalsLast5(fx.away.name, awayFormMatches);
  }

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "no standings rows and no team fixtures resolved", status: hard.get() };
  return { partial, hardStatus: hard.get() };
}

/** SportScore rows look like { pos, team, team_slug, ... } — keep the exact slug. */
function extractSportScoreSlugRows(root: unknown): Array<{ teamName: string; slug: string }> {
  const out: Array<{ teamName: string; slug: string }> = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || out.length) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        const rec = asRecord(item);
        const teamName = rec ? (asString(rec.team) ?? asString(rowTeamName(rec))) : null;
        const slug = rec ? asString(rec.team_slug) : null;
        if (teamName && slug) out.push({ teamName, slug });
      }
      if (out.length) return;
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const rec = asRecord(node);
    if (rec) for (const value of Object.values(rec)) walk(value, depth + 1);
  };
  walk(root, 0);
  return out;
}

// ── Source 4: OpenLigaDB (German football — season matches + table) ─────────
async function fetchOpenLigaDb(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  const shortcut = OPENLIGADB_SHORTCUTS[fx.leagueSlug];
  if (!shortcut) return { skip: `OpenLigaDB does not cover league '${fx.leagueSlug}'` };
  const base = OPENLIGADB_BASE();
  const hard = hardStatusTracker();

  // German seasons start in autumn: 2026-08 → season "2026".
  const date = new Date(fx.date);
  const season = date.getUTCMonth() + 1 >= 7 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;

  const table = await fetchSourceJson(`${base}/getbltable/${shortcut}/${season}`, deadline);
  hard.note(table.status);
  if (hard.get() === "rate-limited") return { skip: "table rate-limited", status: "rate-limited" };

  interface FinishedMatch { home: string; away: string; hs: number; as: number; date: string }
  const matchesRes = await fetchSourceJson(`${base}/getmatchdata/${shortcut}/${season}`, deadline);
  hard.note(matchesRes.status);
  if (hard.get() === "rate-limited") return { skip: "matches rate-limited", status: "rate-limited" };

  const finished: FinishedMatch[] = [];
  for (const m of asArray(matchesRes.status === "ok" ? matchesRes.data : null)) {
    const rec = asRecord(m);
    const team1 = asString(getPath(rec, "team1.teamName")) ?? "";
    const team2 = asString(getPath(rec, "team2.teamName")) ?? "";
    const results = asArray(rec?.matchResults);
    let hs: number | null = null;
    let as: number | null = null;
    for (const r of results) {
      const rr = asRecord(r);
      if (asNumber(rr?.resultTypeID) === 2) {   // 2 = final result
        hs = asNumber(rr?.pointsTeam1);
        as = asNumber(rr?.pointsTeam2);
      }
    }
    const isFinished = rec?.finished === true || (hs !== null && as !== null);
    if (!isFinished || hs === null || as === null) continue;
    const d = asString(rec?.matchDateTime) ?? "";
    if (d && d >= fx.date) continue;   // only matches already played before this fixture
    finished.push({ home: team1, away: team2, hs, as, date: d });
  }
  finished.sort((a, b) => (a.date < b.date ? -1 : 1));

  const formOf = (team: string): string[] | null => {
    const own = finished.filter((m) => namesLooselyMatch(m.home, team) || namesLooselyMatch(m.away, team)).slice(-5);
    if (!own.length) return null;
    return own.map((m) => {
      const isHome = namesLooselyMatch(m.home, team);
      const sf = isHome ? m.hs : m.as;
      const sa = isHome ? m.as : m.hs;
      return sf > sa ? "W" : sf < sa ? "L" : "D";
    });
  };

  const partial: Partial<ExternalMatchData> = {};
  if (table.status === "ok") {
    const rows = extractTableRows(table.data);
    if (rows.length) {
      partial.leagueTablePositionHome = positionForTeam(rows, fx.home.name);
      partial.leagueTablePositionAway = positionForTeam(rows, fx.away.name);
    }
  }
  partial.formHome = formOf(fx.home.name);
  partial.formAway = formOf(fx.away.name);
  partial.homeAvgGoalsLast5 = avgGoalsLast5(fx.home.name, finished);
  partial.awayAvgGoalsLast5 = avgGoalsLast5(fx.away.name, finished);
  const meetings = finished.filter(
    (m) => (namesLooselyMatch(m.home, fx.home.name) && namesLooselyMatch(m.away, fx.away.name)) ||
            (namesLooselyMatch(m.home, fx.away.name) && namesLooselyMatch(m.away, fx.home.name)),
  ).slice(-5);
  partial.h2h = meetings.length
    ? meetings.map((m) => h2hResultFor(fx.home.name, fx.away.name, m.home, m.away, m.hs, m.as)).filter((r): r is "HomeWin" | "Draw" | "AwayWin" => r !== null)
    : null;

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "no table rows and no finished matches matched the teams" };
  return { partial };
}

// ── Source 5: Premier League official (pulselive footballapi) ───────────────
async function fetchPremierLeague(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  if (fx.leagueSlug !== "eng.1") return { skip: `Premier League API does not cover '${fx.leagueSlug}'` };
  const base = PL_API_BASE();
  const partial: Partial<ExternalMatchData> = {};
  const hard = hardStatusTracker();

  const standings = await fetchSourceJson(
    `${base}/soccer/standings?comps=1&page=0&pageSize=100&altIds=true`, deadline,
  );
  hard.note(standings.status);
  if (hard.get() === "rate-limited") return { skip: "standings rate-limited", status: "rate-limited" };
  if (standings.status === "ok") {
    const rows = extractTableRows(standings.data);
    if (rows.length) {
      partial.leagueTablePositionHome = positionForTeam(rows, fx.home.name);
      partial.leagueTablePositionAway = positionForTeam(rows, fx.away.name);
    }
  }

  const form = await fetchSourceJson(`${base}/soccer/form?comps=1&page=0&pageSize=40&altIds=true`, deadline);
  hard.note(form.status);
  if (hard.get() === "rate-limited") return { skip: "form rate-limited", status: "rate-limited" };
  if (form.status === "ok") {
    const entries = extractFormEntries(form.data);
    const home = entries.find((e) => namesLooselyMatch(e.teamName, fx.home.name));
    const away = entries.find((e) => namesLooselyMatch(e.teamName, fx.away.name));
    if (home) partial.formHome = home.letters;
    if (away) partial.formAway = away.letters;
  }

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "no standings/form rows matched the teams", status: hard.get() };
  return { partial, hardStatus: hard.get() };
}

// ── Source 7: Lega Serie A (public classification JSON) ─────────────────────
async function fetchSerieA(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  if (fx.leagueSlug !== "ita.1") return { skip: `Serie A API does not cover '${fx.leagueSlug}'` };
  const date = new Date(fx.date);
  const startYear = date.getUTCMonth() + 1 >= 7 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
  const stagione = `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
  const res = await fetchSourceJson(
    `${SERIEA_API_BASE()}/api/stats/Classificacompleta?CAMPIONATO=A&STAGIONE=${stagione}&TURNO=UNICO&GIRONE=UNI`,
    deadline,
  );
  if (res.status !== "ok") return { skip: `classification ${res.status}` };
  const rows = extractTableRows(res.data);
  if (!rows.length) return { skip: "no classification rows found" };
  const partial: Partial<ExternalMatchData> = {
    leagueTablePositionHome: positionForTeam(rows, fx.home.name),
    leagueTablePositionAway: positionForTeam(rows, fx.away.name),
  };
  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "no classification rows matched the teams" };
  return { partial };
}

// ── Source 8: TheSportsDB (free tier — team resolve, last events, table) ─────
async function fetchTheSportsDb(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  const base = `${TSDB_BASE()}/api/v1/json/${TSDB_KEY()}`;
  const hard = hardStatusTracker();

  const resolveTeam = async (name: string): Promise<string | null> => {
    const res = await fetchSourceJson(`${base}/searchteams.php?t=${encodeURIComponent(name)}`, deadline);
    hard.note(res.status);
    if (res.status !== "ok") return null;
    const teams = asArray(getPath(res.data, "teams"));
    for (const t of teams) {
      const rec = asRecord(t);
      const teamName = asString(rec?.strTeam);
      const id = asString(rec?.idTeam);
      if (teamName && id && namesLooselyMatch(teamName, name)) return id;
    }
    return null;
  };

  interface PastEvent { home: string; away: string; hs: number; as: number; date: string }
  const lastEvents = async (teamId: string): Promise<PastEvent[] | null> => {
    const res = await fetchSourceJson(`${base}/eventslast.php?id=${encodeURIComponent(teamId)}`, deadline);
    hard.note(res.status);
    if (res.status !== "ok") return null;
    const results = asArray(getPath(res.data, "results"));
    const events: PastEvent[] = [];
    for (const e of results) {
      const rec = asRecord(e);
      const hs = asNumber(rec?.intHomeScore);
      const as = asNumber(rec?.intAwayScore);
      const home = asString(rec?.strHomeTeam) ?? "";
      const away = asString(rec?.strAwayTeam) ?? "";
      if (hs === null || as === null || !home || !away) continue;   // not played yet
      events.push({ home, away, hs, as, date: asString(rec?.dateEvent) ?? "" });
    }
    return events.sort((x, y) => (x.date < y.date ? -1 : 1));
  };

  const [homeId, awayId] = await Promise.all([resolveTeam(fx.home.name), resolveTeam(fx.away.name)]);
  if (!homeId && !awayId) return { skip: "could not resolve either team" };

  const partial: Partial<ExternalMatchData> = {};
  const homeEvents = homeId ? await lastEvents(homeId) : null;
  const awayEvents = awayId ? await lastEvents(awayId) : null;

  const formOf = (team: string, events: PastEvent[] | null): string[] | null => {
    if (!events?.length) return null;
    const own = events.filter((m) => namesLooselyMatch(m.home, team) || namesLooselyMatch(m.away, team)).slice(-5);
    if (!own.length) return null;
    return own.map((m) => {
      const isHome = namesLooselyMatch(m.home, team);
      const sf = isHome ? m.hs : m.as;
      const sa = isHome ? m.as : m.hs;
      return sf > sa ? "W" : sf < sa ? "L" : "D";
    });
  };
  partial.formHome = formOf(fx.home.name, homeEvents);
  partial.formAway = formOf(fx.away.name, awayEvents);
  partial.homeAvgGoalsLast5 = avgGoalsLast5(fx.home.name, homeEvents ?? []);
  partial.awayAvgGoalsLast5 = avgGoalsLast5(fx.away.name, awayEvents ?? []);

  if (homeEvents?.length) {
    const meetings = homeEvents.filter(
      (m) => (namesLooselyMatch(m.home, fx.home.name) && namesLooselyMatch(m.away, fx.away.name)) ||
              (namesLooselyMatch(m.home, fx.away.name) && namesLooselyMatch(m.away, fx.home.name)),
    );
    partial.h2h = meetings.length
      ? meetings.map((m) => h2hResultFor(fx.home.name, fx.away.name, m.home, m.away, m.hs, m.as)).filter((r): r is "HomeWin" | "Draw" | "AwayWin" => r !== null)
      : null;
  }

  // League table (only when the league has a known TheSportsDB id).
  const leagueId = TSDB_LEAGUE_IDS[fx.leagueSlug];
  if (leagueId) {
    const date = new Date(fx.date);
    const startYear = date.getUTCMonth() + 1 >= 7 ? date.getUTCFullYear() : date.getUTCFullYear() - 1;
    const season = `${startYear}-${startYear + 1}`;
    const table = await fetchSourceJson(`${base}/lookuptable.php?l=${leagueId}&s=${season}`, deadline);
    hard.note(table.status);
    if (table.status === "ok") {
      const rows = extractTableRows(table.data);
      if (rows.length) {
        partial.leagueTablePositionHome = positionForTeam(rows, fx.home.name);
        partial.leagueTablePositionAway = positionForTeam(rows, fx.away.name);
      }
    }
  }

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "no form/table fields resolved", status: hard.get() };
  return { partial, hardStatus: hard.get() };
}

// ── Source 9: API-Football (keyed — injuries, real xG, odds) ────────────────
async function fetchApiFootball(fx: FixtureLite, deadline: number): Promise<SourceFetch> {
  const key = API_FOOTBALL_KEY();
  if (!key) return { skip: "no API_FOOTBALL_KEY configured — source unavailable (not a failure)" };
  const base = API_FOOTBALL_BASE();
  const headers = { "x-apisports-key": key };
  const hard = hardStatusTracker();

  const day = fx.date.slice(0, 10);
  const fixtures = await fetchSourceJson(`${base}/fixtures?date=${day}`, deadline, headers);
  hard.note(fixtures.status);
  if (fixtures.status !== "ok") return { skip: `fixture search ${fixtures.status}`, status: hard.get() };

  const response = asArray(getPath(fixtures.data, "response"));
  const match = response.find((f) => {
    const rec = asRecord(f);
    const h = asString(getPath(rec, "teams.home.name")) ?? "";
    const a = asString(getPath(rec, "teams.away.name")) ?? "";
    return namesLooselyMatch(h, fx.home.name) && namesLooselyMatch(a, fx.away.name);
  });
  const fixtureId = asNumber(getPath(asRecord(match), "fixture.id"));
  if (!fixtureId) return { skip: "fixture not found for these teams/date" };

  const partial: Partial<ExternalMatchData> = {};

  // Real expected goals (available for in-play / finished fixtures).
  const stats = await fetchSourceJson(`${base}/fixtures/statistics?fixture=${fixtureId}`, deadline, headers);
  hard.note(stats.status);
  if (stats.status === "ok") {
    const entries = asArray(getPath(stats.data, "response"));
    const xgFor = (idx: number): number | null => {
      const rec = asRecord(entries[idx]);
      for (const s of asArray(rec?.statistics)) {
        const sr = asRecord(s);
        if (asString(sr?.type)?.toLowerCase() === "expected_goals") {
          const v = asNumber(sr?.value);
          if (v !== null) return v;
        }
      }
      return null;
    };
    const hx = xgFor(0);
    const ax = xgFor(1);
    if (hx !== null) partial.homeXG = hx;
    if (ax !== null) partial.awayXG = ax;
  }

  // Injuries / suspensions (player names grouped per team).
  const injuries = await fetchSourceJson(`${base}/injuries?fixture=${fixtureId}`, deadline, headers);
  hard.note(injuries.status);
  if (injuries.status === "ok") {
    const homeNames: string[] = [];
    const awayNames: string[] = [];
    for (const item of asArray(getPath(injuries.data, "response"))) {
      const rec = asRecord(item);
      const player = asString(getPath(rec, "player.name"));
      const team = asString(getPath(rec, "team.name"));
      if (!player || !team) continue;
      if (namesLooselyMatch(team, fx.home.name)) homeNames.push(player);
      else if (namesLooselyMatch(team, fx.away.name)) awayNames.push(player);
    }
    if (homeNames.length) partial.injuriesHome = homeNames;
    if (awayNames.length) partial.injuriesAway = awayNames;
  }

  const filled = Object.entries(partial).filter(([, v]) => v !== null);
  if (!filled.length) return { skip: "fixture found but no xG/injury fields available", status: hard.get() };
  return { partial, note: `fixture ${fixtureId}`, hardStatus: hard.get() };
}

// ─── Source registry ─────────────────────────────────────────────────────────

const SOURCE_FETCHERS: Partial<Record<SourceId, SourceFetcher>> = {
  ESPN:                 fetchEspn,
  SportScore:           fetchSportScore,
  OpenLigaDB:           fetchOpenLigaDb,
  PremierLeagueOfficial: fetchPremierLeague,
  SerieAOfficial:       fetchSerieA,
  TheSportsDB:          fetchTheSportsDb,
  ApiFootball:          fetchApiFootball,
};

const notIntegratedLogged = new Set<SourceId>();

// ─── Orchestration: priority walk + merge + cache + logging ──────────────────

/** Fields of ExternalMatchData that a source can contribute. */
const DATA_FIELDS = [
  "formHome", "formAway", "h2h", "homeXG", "awayXG",
  "homeAvgGoalsLast5", "awayAvgGoalsLast5",
  "leagueTablePositionHome", "leagueTablePositionAway",
  "oddsMovement",
  "homeFormation", "awayFormation",
] as const;

function hasUsableContextValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      entry !== null && entry !== undefined &&
      (typeof entry !== "string" || entry.trim().length > 0),
    );
  }
  return typeof value === "boolean";
}

// NOTE: injuriesHome/injuriesAway are deliberately NOT part of the completeness
// contract. Only the keyed API-Football source ever filled them, so requiring
// them made `isComplete` false on every normal walk and forced all seven
// sources to be tried on every fixture. The fields still exist on the payload
// and still feed the injury ranking context when a source reports them — they
// simply no longer trigger extra network sweeps or completeness penalties.
type DataField = (typeof DATA_FIELDS)[number];

/** One source attempt, for the per-match monitoring log. */
export interface SourceAttempt {
  source:  SourceId;
  status:  "ok" | "skipped" | "timeout" | "rate-limited" | "not-found"
          | "server-error" | "http-error" | "network-error" | "invalid-json" | "cooldown";
  ms:      number;
  fields?: string[];
  detail?: string;
}

/** Result of a successful multi-source aggregation. */
export interface EnrichmentOutcome {
  /** Cache key this outcome is stored under (`cache:${leagueSlug}:${eventId}`). */
  cacheKey:       string;
  data:           ExternalMatchData;
  /** Highest-priority source that contributed at least one field. */
  primarySource:  SourceId;
  /** Which source provided each field (first-wins by priority). */
  fieldSources:   Partial<Record<DataField, SourceId>>;
  /** Every source tried, in order, with its outcome. */
  attempts:       SourceAttempt[];
}

function emptyExternalData(): ExternalMatchData {
  return {
    formHome: null, formAway: null, h2h: null,
    homeXG: null, awayXG: null,
    homeAvgGoalsLast5: null, awayAvgGoalsLast5: null,
    leagueTablePositionHome: null, leagueTablePositionAway: null,
    injuriesHome: null, injuriesAway: null,
    oddsMovement: null,
    homeFormation: null, awayFormation: null,
  };
}

/**
 * Fetch real enrichment data for a fixture from the multi-source aggregator.
 *
 * Priority-ordered, cached (2h per `cache:${leagueSlug}:${eventId}`), 15s
 * budget per source, 5-minute cooldown after a 429, immediate skip on 404/5xx,
 * partial data kept field-by-field (first-wins by priority).
 *
 * Returns null when this context mesh contributes no usable field. The caller
 * must still try canonical stats and odds sources before deciding whether the
 * fixture can be ranked.
 */
export async function fetchExternalMatchData(
  fx: FixtureLite,
): Promise<EnrichmentOutcome | null> {
  const cacheKey = `cache:${fx.leagueSlug}:${fx.id}`;

  // Cache first — never re-fetch while an entry is fresh.
  const cached = enrichmentCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ENRICHMENT_CACHE_TTL_MS) {
    return cached.outcome;
  }

  const sources = sourcesForLeague(fx.leagueSlug);
  const blocked = BLOCKED_SOURCES();

  const data = emptyExternalData();
  const fieldSources: Partial<Record<DataField, SourceId>> = {};
  const attempts: SourceAttempt[] = [];

  for (const source of sources) {
    const isComplete = DATA_FIELDS.every((f) => data[f] !== null);
    if (isComplete) break;

    const start = Date.now();

    if (blocked.has(source)) {
      attempts.push({ source, status: "skipped", ms: 0, detail: "blocked via ORACLE_BLOCK_SOURCES (test simulation)" });
      continue;
    }
    if (isCoolingDown(source)) {
      attempts.push({ source, status: "cooldown", ms: 0, detail: "rate-limited earlier — 5-minute cooldown active" });
      continue;
    }
    const notIntegrated = NOT_INTEGRATED[source];
    if (notIntegrated || !SOURCE_FETCHERS[source]) {
      if (!notIntegratedLogged.has(source)) {
        console.log(`[oracle] source '${source}' skipped: ${notIntegrated ?? "no fetcher registered"}`);
        notIntegratedLogged.add(source);
      }
      attempts.push({ source, status: "skipped", ms: 0, detail: notIntegrated ?? "no fetcher registered" });
      continue;
    }

    let attempt: SourceAttempt;
    let rateLimited = false;
    try {
      const result = await SOURCE_FETCHERS[source]!(fx, Date.now() + SOURCE_TIMEOUT_MS);
      if ("skip" in result) {
        attempt = { source, status: result.status ?? "skipped", ms: Date.now() - start, detail: result.skip };
        if (result.status === "rate-limited") rateLimited = true;
      } else {
        const fields: string[] = [];
        for (const field of DATA_FIELDS) {
          const value = result.partial[field];
          if (hasUsableContextValue(value) && data[field] === null) {
            // first-wins by priority
            (data as unknown as Record<DataField, unknown>)[field] = value;
            fieldSources[field] = source;
            fields.push(field);
          }
        }
        attempt = fields.length
          ? { source, status: "ok", ms: Date.now() - start, fields }
          : { source, status: result.hardStatus ?? "skipped", ms: Date.now() - start, detail: "source returned no usable field" };
        if (result.hardStatus === "rate-limited") rateLimited = true;
      }
    } catch (err) {
      attempt = {
        source, status: "network-error", ms: Date.now() - start,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    // 429 (on any sub-request) → the source is unavailable for 5 minutes.
    if (rateLimited || attempt.status === "rate-limited") setCooldown(source);
    attempts.push(attempt);
  }

  const filled = DATA_FIELDS.filter((f) => data[f] !== null);
  if (!filled.length) {
    // This context mesh is empty; do not cache so its sources can be retried.
    // The Oracle orchestration still runs the independent canonical stats mesh.
    console.error(
      `[oracle] context mesh returned no usable field for ${cacheKey} ` +
      `(${attempts.map((a) => `${a.source}=${a.status}`).join(", ")}); canonical stats and odds meshes will still be tried`,
    );
    return null;
  }

  const primarySource = fieldSources[filled[0]] ?? attempts.find((a) => a.status === "ok")?.source ?? "ESPN";
  const outcome: EnrichmentOutcome = { cacheKey, data, primarySource, fieldSources, attempts };
  enrichmentCache.set(cacheKey, { at: Date.now(), outcome });

  // Opportunistic cache cleanup — keep the map bounded.
  if (enrichmentCache.size > 500) {
    const cutoff = Date.now() - ENRICHMENT_CACHE_TTL_MS;
    for (const [key, entry] of enrichmentCache) {
      if (entry.at < cutoff) enrichmentCache.delete(key);
    }
  }

  // Part 3 logging — which source was used, which fields are missing.
  const missing = DATA_FIELDS.filter((f) => data[f] === null);
  const contributors = [...new Set(Object.values(fieldSources))].join(" + ");
  console.log(
    `[oracle] enrichment ${cacheKey} → source: ${contributors} | provided: ${filled.join(",")} ` +
    `| missing: ${missing.join(",") || "none"} | attempts: ${attempts.map((a) => `${a.source}=${a.status}${a.detail ? `(${a.detail})` : ""}`).join(", ")}`,
  );
  return outcome;
}

/** Test/debug helper — drop a cached enrichment outcome. */
export function clearEnrichmentCache(cacheKey?: string): void {
  if (cacheKey) enrichmentCache.delete(cacheKey);
  else enrichmentCache.clear();
}

// ─── Poisson math ──────────────────────────────────────────────────────────────
function poissonPmf(lambda: number, k: number): number {
  return Math.exp(-lambda) * Math.pow(lambda, k) / factorial(k);
}
function poissonCdf(lambda: number, k: number): number {
  let sum = 0;
  for (let i = 0; i <= k; i++) sum += poissonPmf(lambda, i);
  return Math.min(sum, 1);
}
function poissonGe(lambda: number, k: number): number {
  return Math.max(0, 1 - poissonCdf(lambda, k - 1));
}
function factorial(n: number): number {
  if (n <= 1) return 1;
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

// ─── Build a rich Market from raw values ────────────────────────────────────────
//
// The confidence fields are deliberately derived from the PROBABILITY alone and
// declare that: `mkMarket` is only used before real evidence is attached, so
// every field it fills is a model quantity (no sample-size claim, no invented
// interval). `runOracle` then replaces CI/SE/MQS with the real-evidence values
// from `evidenceConfidence()` once the enrichment and stats are known.
let _mktIdx = 0;
function mkMarket(
  name: string,
  selection: string,
  hitRate: number,
  family: string,
  reason: string,
  outcome: "HIT" | "MISS" | "PENDING" = "PENDING",
  explanation?: MarketExplanation
): Market {
  const clampedHr = Math.min(Math.max(hitRate, 0.01), 0.99);
  const fairOdds = parseFloat((1 / clampedHr).toFixed(2));
  // Placeholder interval: the point estimate itself. It is replaced with the
  // real Wilson interval as soon as a sample size exists (see runOracle).
  const ciLower = clampedHr;
  const ciUpper = clampedHr;
  const fairOddsWorst = parseFloat((1 / ciLower).toFixed(2));
  // Model-quality placeholder: selectivity only, scaled to 0..10. The real MQS
  // (coverage + sample size + selectivity) replaces it in runOracle.
  const mqs = parseFloat((10 * Math.max(clampedHr, 1 - clampedHr)).toFixed(1));
  const grade = clampedHr >= 0.88 ? "A" : clampedHr >= 0.75 ? "B" : clampedHr >= 0.60 ? "C" : "D";
  const confidence: "HIGH" | "MEDIUM" | "LOW" = clampedHr >= 0.75 ? "HIGH" : clampedHr >= 0.60 ? "MEDIUM" : "LOW";
  return {
    id: `mkt_${++_mktIdx}`,
    name,
    selection,
    hitRate:       clampedHr,
    ciLower,
    ciUpper,
    ciWidth:       0,
    fairOdds,
    fairOddsBest:  parseFloat((1 / ciUpper).toFixed(2)),
    fairOddsWorst,
    mqs,
    disagreementIndex: 0,
    grade,
    confidence,
    rejected:      clampedHr < 0.50,
    niche:         false,
    reason,
    family,
    outcome,
    explanation,
  };
}

// ─── Verification helpers for post-match ────────────────────────────────────────
function verifyGoalLine(over: boolean, actual: number, line: number): "HIT" | "MISS" {
  return (actual > line) === over ? "HIT" : "MISS";
}
function verifyBtts(yes: boolean, hScore: number, aScore: number): "HIT" | "MISS" {
  return ((hScore > 0 && aScore > 0) === yes) ? "HIT" : "MISS";
}
function verifyResult(sel: string, hScore: number, aScore: number, hName: string): "HIT" | "MISS" {
  if (sel.includes("Win") && (sel.includes(hName) || sel.startsWith(hName))) return hScore > aScore ? "HIT" : "MISS";
  if (sel.includes("Win")) return aScore > hScore ? "HIT" : "MISS";
  if (sel === "Draw") return hScore === aScore ? "HIT" : "MISS";
  return "MISS";
}
function verifyDc(sel: string, hScore: number, aScore: number, hName: string): "HIT" | "MISS" {
  const homeWin = hScore > aScore, draw = hScore === aScore, awayWin = aScore > hScore;
  if (sel.includes(hName) && sel.includes("Draw")) return (homeWin || draw) ? "HIT" : "MISS";
  if (sel.includes("Draw") && !sel.includes(hName)) return (draw || awayWin) ? "HIT" : "MISS";
  return (homeWin || awayWin) ? "HIT" : "MISS";
}

// ─── λ adapter: only source-backed inputs may vote in selector factors ────────
export function toLambdaSet(
  stats: CanonicalMatchStats | null | undefined,
  homeGoalInput: number | null,
  awayGoalInput: number | null,
): NullableLambdaSet {
  const observedRate = (value: number | null | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const pairSum = (home: number | null | undefined, away: number | null | undefined): number | null => {
    const homeRate = observedRate(home);
    const awayRate = observedRate(away);
    return homeRate === null || awayRate === null ? null : homeRate + awayRate;
  };
  return {
    homeGoals:         observedRate(homeGoalInput),
    awayGoals:         observedRate(awayGoalInput),
    // Corners/cards are expected rates only when the source supplies their
    // explicit per-game averages; raw event counts have no exposure basis.
    homeCorners:       observedRate(stats?.home.avgCornersPerGame),
    awayCorners:       observedRate(stats?.away.avgCornersPerGame),
    homeCards:         observedRate(stats?.home.avgCardsPerGame),
    awayCards:         observedRate(stats?.away.avgCardsPerGame),
    homeSot:           observedRate(stats?.home.shotsOnTarget),
    awaySot:           observedRate(stats?.away.shotsOnTarget),
    homeShots:         observedRate(stats?.home.shots),
    awayShots:         observedRate(stats?.away.shots),
    homeOffsides:      observedRate(stats?.home.offsides),
    awayOffsides:      observedRate(stats?.away.offsides),
    homeGoalKicks:     observedRate(stats?.home.goalKicks),
    awayGoalKicks:     observedRate(stats?.away.goalKicks),
    homeSaves:         observedRate(stats?.home.saves),
    awaySaves:         observedRate(stats?.away.saves),
    homeThrowIns:      observedRate(stats?.home.throwIns),
    awayThrowIns:      observedRate(stats?.away.throwIns),
    homeFouls:         observedRate(stats?.home.fouls),
    awayFouls:         observedRate(stats?.away.fouls),
    aerialTotal:       pairSum(stats?.home.aerialBattlesWon, stats?.away.aerialBattlesWon),
    passesTotal:       pairSum(stats?.home.passes, stats?.away.passes),
    interceptionsHome: observedRate(stats?.home.interceptions),
    interceptionsAway: observedRate(stats?.away.interceptions),
    dribblingHome:     observedRate(stats?.home.dribbling),
    dribblingAway:     observedRate(stats?.away.dribbling),
    // Raw card/penalty counts do not carry the exposure denominator needed
    // for an event probability, so they cannot be substituted here.
    redCardProb:       null,
    penaltyProb:       null,
    calibrationNotes:  [],
  };
}

/** Source list distinguishes observed providers from model-only baselines. */
function enrichmentSources(
  enrichment?: EnrichmentOutcome | null,
  marketPrices: readonly RealMarketPrice[] = [],
  stats?: CanonicalMatchStats | null,
  statFieldSources?: StatsFieldSources,
  contextFieldSources?: Partial<Record<ContextDataField, string>>,
  marketOddsSource?: string | null,
  modelBaselineFamilies: readonly string[] = [],
): DeepStatsVector["sources"] {
  const sources: DeepStatsVector["sources"] = [
    { name: "ESPN Scoreboard API", trust: null, coverage: "Fixture identity and kickoff context; not a team-stat source." },
  ];
  const oddsProviders = [...new Set(marketPrices.map((price) =>
    price.bookmaker ? `${price.source} (${price.bookmaker})` : price.source,
  ))];
  if (marketPrices.length) {
    sources.push({
      name: `Real bookmaker prices — ${oddsProviders.join(" + ")}`,
      trust: null,
      coverage: `${marketPrices.length} actual quote(s); per-market best prices are attached only to matching picks`,
    });
  }
  if (marketOddsSource) {
    sources.push({ name: marketOddsSource, trust: null, coverage: "Reported 1X2 odds, de-vigged for market probabilities." });
  }

  const attributedProviders = [
    ...Object.values(statFieldSources?.home ?? {}),
    ...Object.values(statFieldSources?.away ?? {}),
  ];
  const statsProviders = [...new Set([
    ...(stats?.metadata.sources ?? []),
    ...attributedProviders,
  ])];
  if (statsProviders.length) {
    sources.push({
      name: `Canonical stats aggregator — ${statsProviders.join(" + ")}`,
      trust: null,
      coverage: `${attributedProviders.length} home/away field attribution(s); exact mappings are in fieldSources`,
    });
  }

  const filled = enrichment
    ? DATA_FIELDS.filter((field) => enrichment.data[field] !== null)
    : [];
  const contextProviders = [...new Set([
    ...Object.values(enrichment?.fieldSources ?? {}),
    ...Object.values(contextFieldSources ?? {}),
  ])];
  if (filled.length || contextProviders.length) {
    sources.push({
      name: `Match context enrichment — ${contextProviders.join(" + ") || "provider not reported"}`,
      trust: null,
      coverage: `${filled.length}/${DATA_FIELDS.length} real fields (${filled.join(", ") || "none"})`,
    });
  }
  if (modelBaselineFamilies.length) {
    sources.push({
      name: "League Priors DB (model baseline)",
      trust: null,
      coverage: `Fallback model rates for ${modelBaselineFamilies.join(", ")}; not team-specific evidence or reported match statistics.`,
    });
  }
  return sources;
}

/** Real coverage-based completeness score (0..100) across both stat pipelines. */
function enrichmentCompleteness(
  enrichment?: EnrichmentOutcome | null,
  stats?: CanonicalMatchStats | null,
): number {
  const contextCoverage = enrichment
    ? DATA_FIELDS.filter((field) => enrichment.data[field] !== null).length / DATA_FIELDS.length
    : 0;
  const statSlots = stats ? Object.values(stats.home).length + Object.values(stats.away).length : 0;
  const filledStatSlots = stats
    ? [...Object.values(stats.home), ...Object.values(stats.away)].filter((value) => value !== null).length
    : 0;
  const canonicalCoverage = statSlots > 0 ? filledStatSlots / statSlots : 0;
  return Math.round(45 + Math.max(contextCoverage, canonicalCoverage) * 50);
}

// ─── Confidence gate wiring (source provenance + policy) ─────────────────────
//
// The selector computes the match-level confidence score; the oracle supplies
// the provenance half of it (which feeds actually answered, and how much of the
// enrichment contract they filled) and chooses the gate policy.
//
// Env overrides (all optional):
//   ORACLE_CONFIDENCE_THRESHOLD       e.g. "75" or "0.75"  (default 75%)
//   ORACLE_CONFIDENCE_SKIP_THRESHOLD  e.g. "50" or "0.50"  (default 50%)
//   ORACLE_CONFIDENCE_POLICY          flag | trim | skip   (default trim)
//   ORACLE_LOW_CONFIDENCE_PICKS       e.g. "3"             (default 3)
//   ORACLE_CONFIDENCE_GATE            "off"/"false" disables the gate
//                                     (score still computed + logged)

/** Parse a 0..1 fraction or a 0..100 percentage from an env var. */
function parseConfidenceLevel(raw: string, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  const frac = n > 1 ? n / 100 : n;
  return Math.min(Math.max(frac, 0), 1);
}

/** Gate configuration for the oracle pipeline (env-overridable). */
function confidenceOptionsFromEnv(): ConfidenceOptions {
  const policyRaw = env("ORACLE_CONFIDENCE_POLICY").toLowerCase();
  const policy: ConfidencePolicy =
    policyRaw === "flag" || policyRaw === "skip" || policyRaw === "trim"
      ? policyRaw
      : "trim"; // production default: cut low-confidence matches down to Top-3
  const gate = env("ORACLE_CONFIDENCE_GATE").toLowerCase();
  const picksRaw = Number(env("ORACLE_LOW_CONFIDENCE_PICKS"));
  return {
    threshold:     parseConfidenceLevel(env("ORACLE_CONFIDENCE_THRESHOLD"), DEFAULT_CONFIDENCE_THRESHOLD),
    skipThreshold: parseConfidenceLevel(env("ORACLE_CONFIDENCE_SKIP_THRESHOLD"), DEFAULT_CONFIDENCE_SKIP_THRESHOLD),
    policy,
    lowConfidencePickCount: Number.isFinite(picksRaw) && picksRaw >= 1
      ? Math.round(picksRaw)
      : DEFAULT_LOW_CONFIDENCE_PICK_COUNT,
    enabled: !(gate === "off" || gate === "false" || gate === "0"),
  };
}

/**
 * Source-priority input for the confidence gate.
 *
 * `primarySource` is the highest-priority feed that answered (ESPN / SportScore
 * rank as high confidence, official league APIs as medium, free aggregators as
 * lower/backfill), `contributingSources` is every feed that filled at least one
 * field, and `fieldCoverage` is the share of the enrichment contract that real
 * data actually covered. Returns undefined when there is no enrichment at all,
 * so the selector excludes the component and redistributes its weight instead
 * of inventing a neutral stand-in.
 */
function buildSourceQuality(
  enrichment?: EnrichmentOutcome | null,
  stats?: CanonicalMatchStats | null,
  statFieldSources?: StatsFieldSources,
  contextFieldSources?: Partial<Record<ContextDataField, string>>,
): SourceQualityContext | undefined {
  const contextContributors = [
    ...(enrichment ? Object.values(enrichment.fieldSources) : []),
    ...Object.values(contextFieldSources ?? {}),
  ];
  const statContributors = [
    ...Object.values(statFieldSources?.home ?? {}),
    ...Object.values(statFieldSources?.away ?? {}),
  ];
  const contributors = [...new Set([
    ...contextContributors,
    ...statContributors,
    ...(stats?.metadata.sources ?? []),
  ])] as string[];
  const primarySource = enrichment?.primarySource ?? stats?.metadata.source ?? contributors[0];
  if (!contributors.length && !primarySource) return undefined;

  const contextCoverage = enrichment
    ? DATA_FIELDS.filter((field) => enrichment.data[field] !== null).length / DATA_FIELDS.length
    : 0;
  const statSlots = stats ? Object.values(stats.home).length + Object.values(stats.away).length : 0;
  const filledStatSlots = stats
    ? [...Object.values(stats.home), ...Object.values(stats.away)].filter((value) => value !== null).length
    : 0;
  const statCoverage = statSlots > 0 ? filledStatSlots / statSlots : 0;
  return {
    primarySource: primarySource ?? "unknown",
    contributingSources: contributors,
    fieldCoverage: Math.max(contextCoverage, statCoverage),
  };
}

// ─── Main oracle ─────────────────────────────────────────────────────────────────
function americanOddsProbability(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return null;
  return value > 0 ? 100 / (value + 100) : -value / (-value + 100);
}

function hasReportedOdds(odds: OddsInfo | null | undefined): boolean {
  if (!odds) return false;
  const hasMoneyLine = [odds.homeML, odds.drawML, odds.awayML]
    .some((value) => americanOddsProbability(value) !== null);
  const hasTotalLine = typeof odds.overUnder === "number" &&
    Number.isFinite(odds.overUnder) && odds.overUnder > 0;
  return hasMoneyLine || hasTotalLine;
}

function deViggedFixtureOdds(odds: OddsInfo | null | undefined) {
  if (!odds) return null;
  const home = americanOddsProbability(odds.homeML);
  const draw = americanOddsProbability(odds.drawML);
  const away = americanOddsProbability(odds.awayML);
  if (home === null || draw === null || away === null) return null;
  const total = home + draw + away;
  if (!Number.isFinite(total) || total <= 0) return null;
  return { home: home / total, draw: draw / total, away: away / total };
}

export interface OracleRunOptions {
  rankingMode?: RankingMode;
  /** Actual bookmaker quotes; absent prices must never be synthesized. */
  marketPrices?: readonly RealMarketPrice[];
  /** Provider attempts for the corresponding live market-price fetch. */
  marketOddsAttempts?: readonly MarketOddsAttempt[];
  /** Normalized real quotes/splits; six-hour movement enters A/B/C/D ranking context when dated. */
  marketWing?: MarketWingResult;
  /** Exact source attribution returned by canonical stats orchestration. */
  statsFieldSources?: StatsFieldSources;
  /** Canonical per-field lifecycle resolved by Universal Ask. */
  statsFieldLifecycle?: CanonicalFixtureFieldStates;
  /** Exact provider attribution for form, xG, H2H, and other legacy context fields. */
  contextFieldSources?: Partial<Record<ContextDataField, string>>;
  /** Effective source order passed to the canonical stats aggregator. */
  statsSourcePriority?: readonly string[];
  /** Sanitized stats-provider statuses; no raw URLs or headers are exposed. */
  statsSourceAttempts?: readonly StatisticalSourceAttempt[];
  /** Whether the aggregator reused a cached merge rather than contacting feeds. */
  statsSourceCacheHit?: boolean;
}

export function runOracle(
  fixture: FixtureLite,
  tables?: TableContext,
  enrichment?: EnrichmentOutcome | null,
  stats?: CanonicalMatchStats | null,
  runOpts?: OracleRunOptions,
): OracleResult {
  _mktIdx = 0;
  const prior = getPrior(fixture.leagueSlug);
  const isPost = fixture.state === "post";
  const hScore = Number(fixture.home.score) || 0;
  const aScore = Number(fixture.away.score) || 0;
  const totalGoals = hScore + aScore;
  const hn = fixture.home.shortName || fixture.home.name;
  const an = fixture.away.shortName || fixture.away.name;
  const hFull = fixture.home.name;

  // ── Goal-model inputs: keep reported xG distinct from other evidence ───────
  // Preference: reported xG (canonical aggregator → legacy enrichment) →
  // real last-five goals-scored averages → league baseline. The baseline is a
  // model fallback only: it is not published as team xG or team-specific data.
  const clampNum = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
  const observedRate = (value: number | null | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const realHomeXG = observedRate(stats?.home.xg) ?? observedRate(enrichment?.data.homeXG);
  const realAwayXG = observedRate(stats?.away.xg) ?? observedRate(enrichment?.data.awayXG);
  const hGf5 = observedRate(enrichment?.data.homeAvgGoalsLast5);
  const aGf5 = observedRate(enrichment?.data.awayAvgGoalsLast5);
  const goalRateUsesLeaguePrior =
    (realHomeXG == null && hGf5 == null) || (realAwayXG == null && aGf5 == null);

  const expHG = realHomeXG != null ? clampNum(realHomeXG, 0.15, 4.5)
    : hGf5 != null ? clampNum(hGf5 * (fixture.neutralSite ? 1.0 : 1.08), 0.15, 4.5)
    : prior.avgGoals * 0.54 * 1.08;
  const expAG = realAwayXG != null ? clampNum(realAwayXG, 0.15, 4.5)
    : aGf5 != null ? clampNum(aGf5, 0.15, 4.5)
    : prior.avgGoals * 0.46;
  const expTotal = expHG + expAG;

  // Which real inputs actually grounded the goal lambdas (drives both the
  // published notes and the completeness score used by the rejection gate).
  const goalsGroundedOn: "xg" | "form" | "none" =
    realHomeXG != null || realAwayXG != null ? "xg"
    : hGf5 != null || aGf5 != null ? "form"
    : "none";

  // Part 1 — Match Explosion Risk Score. Only a complete pair of reported xG
  // values can vote on the xG leg; model priors and goal averages are never
  // relabeled as xG. Recent-goals risk likewise requires both real averages.
  const recentAvgGoals =
    enrichment?.data.homeAvgGoalsLast5 != null && enrichment?.data.awayAvgGoalsLast5 != null
      ? (enrichment.data.homeAvgGoalsLast5 + enrichment.data.awayAvgGoalsLast5) / 2
      : null;

  // 1X2 via bivariate Poisson
  let homeWin = 0, draw = 0, awayWin = 0;
  for (let h = 0; h <= 8; h++) {
    for (let a = 0; a <= 8; a++) {
      const p = poissonPmf(expHG, h) * poissonPmf(expAG, a);
      if (h > a) homeWin += p;
      else if (h === a) draw += p;
      else awayWin += p;
    }
  }
  const tot = homeWin + draw + awayWin;
  homeWin /= tot; draw /= tot; awayWin /= tot;

  // ── Secondary event rates: reported rates first, league baseline else ───────
  // Corners/cards use explicit per-game average fields. Raw event counts do not
  // carry a pre-match exposure basis and are not rate substitutes. Other
  // canonical event rates use the source's pre-match-normalised fields. When a
  // rate is unavailable, the league baseline remains model-only and its market
  // family is capped out of a confident grade below; no fixture-seeded
  // variation is manufactured from missing evidence.
  const statRate = (v: number | null | undefined, fallback: number): number =>
    observedRate(v) ?? fallback;
  const homeShareOf = (home: number, away: number): number => {
    const total = home + away;
    return total <= 0 ? 0.5 : clampNum(home / total, 0.3, 0.7);
  };

  const homeCornersRate = observedRate(stats?.home.avgCornersPerGame);
  const awayCornersRate = observedRate(stats?.away.avgCornersPerGame);
  const realCornersTotal = homeCornersRate !== null && awayCornersRate !== null
    ? homeCornersRate + awayCornersRate : null;
  const expCorners   = statRate(realCornersTotal, prior.avgCorners);
  const cornerShare  = homeCornersRate !== null && awayCornersRate !== null
    ? homeShareOf(homeCornersRate, awayCornersRate)
    : 0.52;
  const expHCorners  = expCorners * cornerShare;
  const expACorners  = expCorners - expHCorners;

  const homeCardsRate = observedRate(stats?.home.avgCardsPerGame);
  const awayCardsRate = observedRate(stats?.away.avgCardsPerGame);
  const realCardsTotal = homeCardsRate !== null && awayCardsRate !== null
    ? homeCardsRate + awayCardsRate : null;
  const expCards     = statRate(realCardsTotal, prior.avgCards);
  const cardShare    = homeCardsRate !== null && awayCardsRate !== null
    ? homeShareOf(homeCardsRate, awayCardsRate)
    : 0.50;
  const expHCards    = expCards * cardShare;
  const expACards    = expCards - expHCards;

  const homeShotsRate = observedRate(stats?.home.shots);
  const awayShotsRate = observedRate(stats?.away.shots);
  const realShotsTotal = homeShotsRate !== null && awayShotsRate !== null
    ? homeShotsRate + awayShotsRate : null;
  const expShots     = statRate(realShotsTotal, prior.avgShots);
  const shotShare    = homeShotsRate !== null && awayShotsRate !== null
    ? homeShareOf(homeShotsRate, awayShotsRate)
    : 0.52;
  const expHShots    = expShots * shotShare;
  const expAShots    = expShots - expHShots;

  const homeSotRate = observedRate(stats?.home.shotsOnTarget);
  const awaySotRate = observedRate(stats?.away.shotsOnTarget);
  const realSotTotal = homeSotRate !== null && awaySotRate !== null
    ? homeSotRate + awaySotRate : null;
  const expSot       = statRate(realSotTotal, prior.avgSot);
  const sotShare     = homeSotRate !== null && awaySotRate !== null
    ? homeShareOf(homeSotRate, awaySotRate)
    : 0.52;
  const expHSot      = expSot * sotShare;
  const expASot      = expSot - expHSot;

  const homeFoulsRate = observedRate(stats?.home.fouls);
  const awayFoulsRate = observedRate(stats?.away.fouls);
  const realFoulsTotal = homeFoulsRate !== null && awayFoulsRate !== null
    ? homeFoulsRate + awayFoulsRate : null;
  const expFouls     = statRate(realFoulsTotal, prior.avgFouls);

  const modelBaselineFamilies = [
    ...(goalRateUsesLeaguePrior ? ["team goal rates"] : []),
    ...(realCornersTotal == null ? ["corners"] : []),
    ...(realCardsTotal == null ? ["cards"] : []),
    ...(realShotsTotal == null ? ["shots"] : []),
    ...(realSotTotal == null ? ["shots on target"] : []),
    ...(realFoulsTotal == null ? ["fouls"] : []),
  ];

  const realThrowIns = (stats?.home.throwIns != null && stats?.away.throwIns != null)
    ? stats.home.throwIns + stats.away.throwIns : null;

  const markets: Market[] = [];

  // ── FAMILY 1: Match Result ──────────────────────────────────────────────────
  const maxResult = Math.max(homeWin, draw, awayWin);
  const resultSel = homeWin > awayWin && homeWin > draw ? `${hn} Win`
    : awayWin > homeWin && awayWin > draw ? `${an} Win` : "Draw";
  markets.push(mkMarket(
    "Match Result (1X2)", resultSel, maxResult, "match_result",
    `Poisson model: H${(homeWin*100).toFixed(0)}% / D${(draw*100).toFixed(0)}% / A${(awayWin*100).toFixed(0)}%`,
    isPost ? verifyResult(resultSel, hScore, aScore, hFull) : "PENDING"
  ));

  // Double Chance
  const dc1x = homeWin + draw, dc12 = homeWin + awayWin, dcx2 = draw + awayWin;
  const maxDc = Math.max(dc1x, dc12, dcx2);
  const dcSel = maxDc === dc1x ? `${hn} or Draw` : maxDc === dc12 ? "Home or Away" : `Draw or ${an}`;
  markets.push(mkMarket(
    "Double Chance", dcSel, maxDc, "match_result",
    `Covers ${(maxDc*100).toFixed(0)}% of Poisson-modelled outcomes`,
    isPost ? verifyDc(dcSel, hScore, aScore, hFull) : "PENDING"
  ));

  // Draw No Bet
  const dnbHome = homeWin / (homeWin + awayWin);
  const dnbSel = dnbHome >= 0.5 ? `${hn} DNB` : `${an} DNB`;
  markets.push(mkMarket(
    "Draw No Bet", dnbSel, Math.max(dnbHome, 1 - dnbHome), "match_result",
    `Excluding draw: H${(dnbHome*100).toFixed(0)}% / A${((1-dnbHome)*100).toFixed(0)}%`,
    "PENDING"
  ));

  // ── FAMILY 2: Goals Over/Under ───────────────────────────────────────────────
  for (const line of [0.5, 1.5, 2.5, 3.5, 4.5]) {
    const overP = poissonGe(expTotal, Math.ceil(line));
    const sel = overP >= 0.5 ? `Over ${line}` : `Under ${line}`;
    const hr = overP >= 0.5 ? overP : 1 - overP;
    markets.push(mkMarket(
      `Total Goals O/U ${line}`, sel, hr, "goals",
      `Goal-model total λ=${expTotal.toFixed(2)} → P(>${line}) = ${(overP*100).toFixed(0)}%`,
      isPost ? verifyGoalLine(overP >= 0.5, totalGoals, line) : "PENDING"
    ));
  }

  // BTTS
  const btts = (1 - Math.exp(-expHG)) * (1 - Math.exp(-expAG));
  markets.push(mkMarket(
    "Both Teams To Score", btts >= 0.5 ? "Yes" : "No", btts >= 0.5 ? btts : 1 - btts, "goals",
    `H-score prob ${((1-Math.exp(-expHG))*100).toFixed(0)}%, A-score prob ${((1-Math.exp(-expAG))*100).toFixed(0)}%`,
    isPost ? verifyBtts(btts >= 0.5, hScore, aScore) : "PENDING"
  ));

  // Team goal lines
  for (const line of [0.5, 1.5, 2.5]) {
    const hOver = poissonGe(expHG, Math.ceil(line));
    const hSel = hOver >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `${hn} Goals O/U ${line}`, hSel, hOver >= 0.5 ? hOver : 1 - hOver, "goals",
      `Home goal-model λ=${expHG.toFixed(2)} → P(>=${Math.ceil(line)})=${(hOver*100).toFixed(0)}%`,
      isPost ? verifyGoalLine(hOver >= 0.5, hScore, line) : "PENDING"
    ));
    const aOver = poissonGe(expAG, Math.ceil(line));
    const aSel = aOver >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `${an} Goals O/U ${line}`, aSel, aOver >= 0.5 ? aOver : 1 - aOver, "goals",
      `Away goal-model λ=${expAG.toFixed(2)} → P(>=${Math.ceil(line)})=${(aOver*100).toFixed(0)}%`,
      isPost ? verifyGoalLine(aOver >= 0.5, aScore, line) : "PENDING"
    ));
  }

  // Clean sheets
  const hCs = Math.exp(-expAG);
  markets.push(mkMarket(
    `${hn} Clean Sheet`, hCs >= 0.5 ? "Yes" : "No", hCs >= 0.5 ? hCs : 1 - hCs, "goals",
    `P(away scores 0) = e^(-${expAG.toFixed(2)}) = ${(hCs*100).toFixed(0)}%`,
    isPost ? ((aScore === 0) === (hCs >= 0.5) ? "HIT" : "MISS") : "PENDING"
  ));
  const aCs = Math.exp(-expHG);
  markets.push(mkMarket(
    `${an} Clean Sheet`, aCs >= 0.5 ? "Yes" : "No", aCs >= 0.5 ? aCs : 1 - aCs, "goals",
    `P(home scores 0) = e^(-${expHG.toFixed(2)}) = ${(aCs*100).toFixed(0)}%`,
    isPost ? ((hScore === 0) === (aCs >= 0.5) ? "HIT" : "MISS") : "PENDING"
  ));

  // ── FAMILY 3: Corners ────────────────────────────────────────────────────────
  for (const line of [8.5, 9.5, 10.5, 11.5, 12.5]) {
    const overP = poissonGe(expCorners, Math.ceil(line));
    const sel = overP >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Corners O/U ${line}`, sel, overP >= 0.5 ? overP : 1 - overP, "corners",
      `Expected ${expCorners.toFixed(1)} corners → P(>${line}) = ${(overP*100).toFixed(0)}%`,
      "PENDING"
    ));
  }
  for (const [nm, exp, line] of [[hn, expHCorners, 4.5], [hn, expHCorners, 5.5], [an, expACorners, 4.5], [an, expACorners, 5.5]] as [string, number, number][]) {
    const op = poissonGe(exp, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `${nm} Corners O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "corners",
      `Expected ${exp.toFixed(1)} → P(>${line}) = ${(op*100).toFixed(0)}%`,
      "PENDING"
    ));
  }

  // ── FAMILY 4: Cards ─────────────────────────────────────────────────────────
  for (const line of [2.5, 3.5, 4.5, 5.5]) {
    const overP = poissonGe(expCards, Math.ceil(line));
    const sel = overP >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Cards O/U ${line}`, sel, overP >= 0.5 ? overP : 1 - overP, "cards",
      `Expected ${expCards.toFixed(1)} cards → P(>${line}) = ${(overP*100).toFixed(0)}%`,
      "PENDING"
    ));
  }
  for (const [nm, exp] of [[hn, expHCards], [an, expACards]] as [string, number][]) {
    const op = poissonGe(exp, 2);
    markets.push(mkMarket(
      `${nm} Cards O/U 1.5`, op >= 0.5 ? "Over 1.5" : "Under 1.5", op >= 0.5 ? op : 1 - op, "cards",
      `Expected ${exp.toFixed(1)} → P(≥2)=${(op*100).toFixed(0)}%`,
      "PENDING"
    ));
  }

  // ── FAMILY 5: Shots & SOT ────────────────────────────────────────────────────
  for (const line of [7.5, 8.5, 9.5, 10.5]) {
    const op = poissonGe(expSot, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total SOT O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "shots",
      `Expected ${expSot.toFixed(1)} SOT → P(>${line})=${(op*100).toFixed(0)}%`,
      "PENDING"
    ));
  }
  for (const line of [22.5, 24.5, 26.5, 28.5]) {
    const op = poissonGe(expShots, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Shots O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "shots",
      `Expected ${expShots.toFixed(1)} shots → P(>${line})=${(op*100).toFixed(0)}%`,
      "PENDING"
    ));
  }
  for (const [nm, exp] of [[hn, expHSot], [an, expASot]] as [string, number][]) {
    for (const line of [2.5, 3.5, 4.5]) {
      const op = poissonGe(exp, Math.ceil(line));
      const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
      markets.push(mkMarket(
        `${nm} SOT O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "shots",
        `Expected ${exp.toFixed(1)} → P(>${line})=${(op*100).toFixed(0)}%`,
        "PENDING"
      ));
    }
  }

  // ── FAMILY 6: Fouls ─────────────────────────────────────────────────────────
  for (const line of [18.5, 21.5, 24.5]) {
    const op = poissonGe(expFouls, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Fouls O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "fouls",
      `Expected ${expFouls.toFixed(1)} fouls`,
      "PENDING"
    ));
  }

  // ── FAMILY 7: Saves (derived from SOT) ────────────────────────────────────────
  const expHSaves = expASot * 0.68;
  const expASaves = expHSot * 0.68;
  for (const [nm, exp] of [[hn, expHSaves], [an, expASaves]] as [string, number][]) {
    for (const line of [2.5, 3.5, 4.5]) {
      const op = poissonGe(exp, Math.ceil(line));
      const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
      markets.push(mkMarket(
        `${nm} GK Saves O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "saves",
        `Expected ${exp.toFixed(1)} saves → P(>${line})=${(op*100).toFixed(0)}%`,
        "PENDING"
      ));
    }
  }

  // ── FAMILY 8: Offsides ────────────────────────────────────────────────────────
  const expOffsides = (expHG * 1.8 + expAG * 1.8);
  for (const line of [1.5, 2.5, 3.5]) {
    const op = poissonGe(expOffsides, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Offsides O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "offsides",
      `Expected ${expOffsides.toFixed(1)} offsides`,
      "PENDING"
    ));
  }

  // ── FAMILY 9: First Half Goals ─────────────────────────────────────────────
  const expFHGoals = expTotal * 0.42;
  for (const line of [0.5, 1.5]) {
    const op = poissonGe(expFHGoals, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `1st Half Goals O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "halftime",
      `First-half goal-model λ≈${expFHGoals.toFixed(2)} → P(>${line})=${(op*100).toFixed(0)}%`,
      "PENDING"
    ));
  }
  // Half Time result
  const htHomeW = homeWin * 0.55 + draw * 0.25;
  const htDraw = 0.50;
  const htAwayW = Math.max(0, 1 - htHomeW - htDraw);
  const maxHT = Math.max(htHomeW, htDraw, htAwayW);
  const htSel = maxHT === htHomeW ? `${hn} HT Win` : maxHT === htDraw ? "HT Draw" : `${an} HT Win`;
  markets.push(mkMarket("Half Time Result", htSel, maxHT, "halftime",
    `H${(htHomeW*100).toFixed(0)}% D${(htDraw*100).toFixed(0)}% A${(htAwayW*100).toFixed(0)}%`, "PENDING"));

  // ── FAMILY 10: Asian Handicap ─────────────────────────────────────────────────
  const ahHomeAdv = homeWin - awayWin;
  const ahLine = ahHomeAdv >= 0.15 ? "-0.5" : ahHomeAdv <= -0.15 ? "+0.5" : "0";
  markets.push(mkMarket(
    "Asian Handicap", `${hn} ${ahLine}`, homeWin > awayWin ? homeWin : awayWin, "handicap",
    `Model edge: H${(homeWin*100).toFixed(0)}% vs A${(awayWin*100).toFixed(0)}%`,
    "PENDING"
  ));

  // ── FAMILY 11: Exact Score ────────────────────────────────────────────────────
  let bestP = 0; let bestScore = "1-1";
  for (let h = 0; h <= 4; h++) {
    for (let a = 0; a <= 4; a++) {
      const p = poissonPmf(expHG, h) * poissonPmf(expAG, a);
      if (p > bestP) { bestP = p; bestScore = `${h}-${a}`; }
    }
  }
  markets.push(mkMarket(
    "Correct Score", bestScore, Math.min(bestP * 1.5, 0.42), "correct_score",
    `Most likely score by Poisson (${(bestP*100).toFixed(1)}% raw)`,
    isPost ? (`${hScore}-${aScore}` === bestScore ? "HIT" : "MISS") : "PENDING"
  ));

  // ── FAMILY 12: Goal Times ──────────────────────────────────────────────────────
  const firstGoalAny = 1 - Math.exp(-expTotal);
  markets.push(mkMarket(
    "Both Teams Score in Both Halves", btts >= 0.5 && expFHGoals > 1.2 ? "Yes" : "No",
    (btts * (expFHGoals > 1.2 ? 0.7 : 0.35)), "goal_times",
    `BTTS ${(btts*100).toFixed(0)}% × First-half activity`, "PENDING"
  ));
  markets.push(mkMarket(
    "First Goal Scorer Team", homeWin > awayWin ? `${hn} to Score First` : `${an} to Score First`,
    Math.max(homeWin * 1.15, awayWin * 1.15, 0.5), "goal_times",
    `Team more likely to lead based on 1X2 model`, "PENDING"
  ));

  // ── FAMILY 13: Possession ─────────────────────────────────────────────────────
  const hPoss = 50 + (homeWin - awayWin) * 30;
  markets.push(mkMarket(
    "Home Team Possession Over 50%", hPoss > 50 ? "Yes" : "No",
    hPoss > 50 ? Math.min(0.5 + (hPoss - 50) / 50, 0.85) : Math.min(0.5 + (50 - hPoss) / 50, 0.85),
    "possession", `Projected H possession ${hPoss.toFixed(0)}%`, "PENDING"
  ));

  // ── FAMILY 14: Player Props (team aggregates) ────────────────────────────────
  // Probabilities come from the Poisson model on the team shot λ — the old
  // 0.62/0.60/0.58 literals were fixed numbers dressed up as model output.
  for (const [nm, exp] of [[hn, expHShots], [an, expAShots]] as [string, number][]) {
    const line = Math.round(exp - 0.5) + 0.5;
    const op = poissonGe(exp, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `${nm} Total Shots O/U ${line}`, sel, op >= 0.5 ? op : 1 - op,
      "player_props", `Team shot λ = ${exp.toFixed(1)} → P(>${line}) = ${(op * 100).toFixed(0)}%`, "PENDING"
    ));
  }

  // ── FAMILY 15: Goal Kicks ──────────────────────────────────────────────────────
  const expGoalKicks = (expHSot * 0.7 + expASot * 0.7 + 4);
  {
    const line = Math.round(expGoalKicks - 0.5) + 0.5;
    const op = poissonGe(expGoalKicks, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Goal Kicks O/U ${line}`, sel, op >= 0.5 ? op : 1 - op,
      "goal_kicks", `Derived from expected SOT → P(>${line}) = ${(op * 100).toFixed(0)}%`, "PENDING"
    ));
  }

  // ── FAMILY 16: Throw-ins ──────────────────────────────────────────────────────
  // Real throw-in counts when a source reported them; otherwise the league
  // baseline (no per-fixture seed).
  // No throw-in baseline exists in LEAGUE_PRIORS, so without a real count the
  // market is not published at all (rather than given an invented λ).
  const expThrowIns = realThrowIns;
  if (expThrowIns != null) {
    const line = Math.round(expThrowIns - 0.5) + 0.5;
    const op = poissonGe(expThrowIns, Math.ceil(line));
    const sel = op >= 0.5 ? `Over ${line}` : `Under ${line}`;
    markets.push(mkMarket(
      `Total Throw-ins O/U ${line}`, sel, op >= 0.5 ? op : 1 - op, "throw_ins",
      `Real throw-in counts: λ = ${expThrowIns.toFixed(1)} → P(>${line}) = ${(op * 100).toFixed(0)}%`,
      "PENDING"
    ));
  }

  // ── FAMILY 17: Attacking Corners (first) ──────────────────────────────────────
  // First-corner probability is the corner-share split of the Poisson rates,
  // clamped to (0,1) — the old `max(homeWin × 1.1, awayWin × 1.1, 0.52)` used
  // the 1X2 split and could hand out a probability above 1.
  {
    const firstCornerP = clampNum(expHCorners / Math.max(0.01, expHCorners + expACorners), 0.05, 0.95);
    markets.push(mkMarket(
      "First Corner Team", firstCornerP >= 0.5 ? `${hn}` : `${an}`,
      Math.max(firstCornerP, 1 - firstCornerP), "corners",
      `Corner share: H ${(firstCornerP * 100).toFixed(0)}% vs A ${((1 - firstCornerP) * 100).toFixed(0)}%`, "PENDING"
    ));
  }

  // ── FAMILY 18: Live Score Halftime/Fulltime ────────────────────────────────────
  const maxHTFT = homeWin * 0.65;
  const htftSel = homeWin > awayWin ? `${hn}/${hn}` : homeWin === awayWin ? "Draw/Draw" : `${an}/${an}`;
  markets.push(mkMarket(
    "HT/FT Result", htftSel, Math.min(maxHTFT, 0.65), "halftime",
    `Most likely HT-FT combination from Poisson model`, "PENDING"
  ));

  // ── FAMILY 19: Consecutive Goals (normally chip-only) ───────────────────────
  // "Team scores 3 goals in a row without the opponent scoring in between".
  // Uses the same exact run-length model as the MarketEngine registry (each
  // goal belongs to the home side with share λH/(λH+λA), Poisson-weighted
  // total). These markets are scored by the selector exactly like every other
  // market, but normal and evidence-backed Rank-Only rankings exclude the
  // "Consecutive Goals" family. A legacy unrestricted registry fallback may
  // expose one diagnostically with verifiability retained; the dedicated UI
  // chip remains their usual view.
  const consecTotal   = Math.max(0.01, expHG + expAG);
  const consecShare   = clampNum(expHG / consecTotal, 0.02, 0.98);
  const consecPHome   = probRunOfAtLeast(consecShare, consecTotal, 3);
  const consecPAway   = probRunOfAtLeast(1 - consecShare, consecTotal, 3);
  const consecPEither = probRunOfEither(consecShare, consecTotal, 3);
  markets.push(mkMarket(
    `${hn} Consecutive Goals (3 in a row)`, "No", 1 - consecPHome, "Consecutive Goals",
    `Run-length model: P(3 in a row by ${hn}) = ${(consecPHome * 100).toFixed(1)}% under λ(H)=${expHG.toFixed(2)} / λ(A)=${expAG.toFixed(2)} — NO is selected unless a real run occurs`,
    "PENDING"
  ));
  markets.push(mkMarket(
    `${an} Consecutive Goals (3 in a row)`, "No", 1 - consecPAway, "Consecutive Goals",
    `Run-length model: P(3 in a row by ${an}) = ${(consecPAway * 100).toFixed(1)}% under λ(H)=${expHG.toFixed(2)} / λ(A)=${expAG.toFixed(2)} — NO is selected unless a real run occurs`,
    "PENDING"
  ));
  markets.push(mkMarket(
    "Either Team Consecutive Goals (3 in a row)", "No", 1 - consecPEither, "Consecutive Goals",
    `Run-length model: P(3 in a row by either team) = ${(consecPEither * 100).toFixed(1)}% under λ(H)=${expHG.toFixed(2)} / λ(A)=${expAG.toFixed(2)} — NO is selected unless a real run occurs`,
    "PENDING"
  ));

  // ── Real-evidence confidence pass ─────────────────────────────────────────
  // The published interval and quality score are rebuilt from the REAL evidence
  // this run actually has: the observed match count behind the per-match stat
  // spreads (or ESPN form games as a weaker proxy) and the fraction of the
  // enrichment contract the sources filled. The previous pass applied the
  // reliability calibration and then wrote a width-0.07 interval whose bounds
  // and MQS were a closed-form function of hitRate — a fabricated precision
  // claim. It is gone; a market with no evidence publishes a point estimate.
  const ctx: MatchVolatility = {
    totalGoals: expTotal,
    evenness:   1 - Math.abs(homeWin - awayWin),
  };
  // Real form history, as carried by the enrichment contract (W/D/L letters).
  const formHomeGames = enrichment?.data.formHome?.length ?? 0;
  const formAwayGames = enrichment?.data.formAway?.length ?? 0;
  const evidenceSamples = Math.max(formHomeGames, formAwayGames);
  const realMarketPrices = fixture.state === "pre" ? runOpts?.marketPrices : undefined;
  const coverageHits = [
    formHomeGames >= 3 && formAwayGames >= 3,
    hasReportedOdds(fixture.odds) || (realMarketPrices?.length ?? 0) > 0,
    (enrichment?.data.h2h?.length ?? 0) >= 3,
    Boolean(enrichment?.data.homeFormation || enrichment?.data.awayFormation),
    stats != null,
    goalsGroundedOn !== "none",
    enrichment?.data.homeXG != null || enrichment?.data.awayXG != null,
    enrichment?.data.leagueTablePositionHome != null && enrichment?.data.leagueTablePositionAway != null,
  ].filter(Boolean).length;
  const evidenceCoverage = coverageHits / 8;

  for (const m of markets) {
    m.hitRate = calibratedWinProb(m, m.hitRate, ctx);
    const conf = evidenceConfidence(m.hitRate, evidenceSamples, evidenceCoverage);
    const clampedHr = Math.min(Math.max(m.hitRate, 0.01), 0.99);
    m.fairOdds      = parseFloat((1 / clampedHr).toFixed(2));
    m.ciLower       = Math.max(0.001, conf.ciLower);
    m.ciUpper       = Math.min(0.999, conf.ciUpper);
    m.ciWidth       = m.ciUpper - m.ciLower;
    m.disagreementIndex = conf.disagreementIndex;
    m.fairOddsBest  = parseFloat((1 / m.ciUpper).toFixed(2));
    m.fairOddsWorst = parseFloat((1 / m.ciLower).toFixed(2));
    m.mqs           = parseFloat(conf.mqs.toFixed(1));
    // A model with no real sample behind it cannot earn grade A/B: demote the
    // letter (and the confidence label) to reflect the absence of evidence.
    if (!conf.sampleBacked) {
      m.grade = m.grade === "A" || m.grade === "B" ? "C" : m.grade;
      m.confidence = "LOW";
    }
  }

  const pricedMarketCount = applyRealMarketPrices(
    markets,
    realMarketPrices,
    hn,
    an,
  );

  // Sort by hitRate desc (full registry order — selection is independent)
  markets.sort((a, b) => b.hitRate - a.hitRate);

  // Partition markets — mark rejected flag
  markets.forEach((m) => { m.rejected = m.hitRate < 0.50; });
  const qualified = markets.filter((m) => !m.rejected);
  const rejected  = markets.filter((m) => m.rejected);

  // Rank via the shared multi-factor selector. Its lambda factors receive
  // reported values only; prior-derived model rates do not stand in for missing
  // xG, shots, corners, saves, or any other source field.
  const lam = toLambdaSet(stats, realHomeXG ?? hGf5, realAwayXG ?? aGf5);
  const lambdaStatuses: Record<string, LambdaStatusDetail> = {
    homeGoals: {
      status: realHomeXG !== null ? "observed" : hGf5 !== null ? "form-derived" : "insufficient_data",
      reason: realHomeXG !== null
        ? "Reported home xG is used."
        : hGf5 !== null
          ? "Reported home last-five goals average is used."
          : "Home goal rate uses a model-only league prior; no source-backed selector lambda is available.",
    },
    awayGoals: {
      status: realAwayXG !== null ? "observed" : aGf5 !== null ? "form-derived" : "insufficient_data",
      reason: realAwayXG !== null
        ? "Reported away xG is used."
        : aGf5 !== null
          ? "Reported away last-five goals average is used."
          : "Away goal rate uses a model-only league prior; no source-backed selector lambda is available.",
    },
  };
  const sourceQuality = buildSourceQuality(
    enrichment,
    stats,
    runOpts?.statsFieldSources,
    runOpts?.contextFieldSources,
  );
  if (sourceQuality && modelBaselineFamilies.length) {
    sourceQuality.fieldCoverage = Math.min(sourceQuality.fieldCoverage ?? 0, 0.59);
  }
  const selection = selectTopPicks(markets, lam, hn, an, undefined, {

    homeTable: tables?.home ??
      (enrichment?.data.leagueTablePositionHome != null
        ? { position: enrichment.data.leagueTablePositionHome } : undefined),
    awayTable: tables?.away ??
      (enrichment?.data.leagueTablePositionAway != null
        ? { position: enrichment.data.leagueTablePositionAway } : undefined),
    context:   buildRankingContext(fixture, enrichment, runOpts?.marketWing, markets),
    // ── Canonical stats (Part 3) — grounds every stat-backed λ in real data
    //    and applies the per-market stat-confidence weight multiplier.
    stats:     stats ?? null,
    // This real-data adapter already chose valid reported/form inputs and nulls;
    // disable the selector's legacy raw-stat lambda substitution path.
    lambdaStatuses,
    // ── Contextual Top-1 ban (Part 1) — match-explosion risk inputs for
    //    high-line Unders (Under 4.5 / 5.5+). Real xG + real last-5 scoring
    //    averages × league factor; the selector demotes the market out of the
    //    Top-1 slot when the risk exceeds the thresholds.
    explosionRisk: {
      combinedXG: realHomeXG != null && realAwayXG != null
        ? realHomeXG + realAwayXG
        : null,
      recentAvgGoals,
      leagueFactor: leagueExplosionFactor(fixture.leagueSlug),
    },
    // ── Confidence gate inputs (selector.ts, Step 8) ────────────────────────
    // Which feeds supplied the real data drives the source-priority component;
    // the policy decides what happens to a low-confidence match.
    sourceQuality,
    confidence:    confidenceOptionsFromEnv(),
    // Ranking mode A (Classic 11-factor) / B (12-Factor) / C (Hybrid) /
    // D (Consensus) — the run option wins, then RANKING_MODE, defaulting to B.
    rankingMode: resolveRankingMode({ rankingMode: runOpts?.rankingMode }),
  });
  const confidence = selection.confidence;
  const top1  = selection.top1;
  const top3  = selection.top3;
  const top5  = selection.top5;
  const top10 = selection.top10;
  // Chip-only families (Consecutive Goals) are excluded from every ranked
  // output — including the safe-mode tiers and the value-pick list.
  const safeMode = qualified.filter((m) => !isRankingExcluded(m) && m.hitRate >= 0.80 && m.disagreementIndex < 0.08);
  const ultraSafe = qualified.filter((m) => !isRankingExcluded(m) && m.hitRate >= 0.88 && m.ciLower >= 0.82);

  // Family counts
  const familyCounts: Record<string, number> = {};
  for (const m of markets) {
    familyCounts[m.family] = (familyCounts[m.family] ?? 0) + 1;
  }

  // Value picks
  const valuePicks = qualified.filter((m) => !isRankingExcluded(m) && (m.valueEdge ?? 0) > 0.02);

  // Lambda vector
  const lambdas: Record<string, string> = {
    "λ(Home Goals)": expHG.toFixed(3),
    "λ(Away Goals)": expAG.toFixed(3),
    "λ(Total Goals)": expTotal.toFixed(3),
    "λ(Home Corners)": expHCorners.toFixed(3),
    "λ(Away Corners)": expACorners.toFixed(3),
    "λ(Home Cards)": expHCards.toFixed(3),
    "λ(Away Cards)": expACards.toFixed(3),
    "λ(Home SOT)": expHSot.toFixed(3),
    "λ(Away SOT)": expASot.toFixed(3),
    "λ(Home Shots)": expHShots.toFixed(3),
    "λ(Away Shots)": expAShots.toFixed(3),
    "λ(Fouls)": expFouls.toFixed(3),
    "λ(Offsides)": expOffsides.toFixed(3),
    "λ(1H Goals)": expFHGoals.toFixed(3),
  };

  // Deep-stat values are observed fields only. Model lambdas (including
  // league-baseline fallbacks) are kept out of this source-backed dashboard.
  const contextFieldSources: Partial<Record<ContextDataField, string>> = {
    ...(enrichment?.fieldSources as Partial<Record<ContextDataField, string>> | undefined),
    ...(runOpts?.contextFieldSources ?? {}),
  };
  const sourceForContext = (field: ContextDataField): string | null =>
    contextFieldSources[field]?.trim() || null;
  const observedStat = (side: "home" | "away", fields: readonly StatKey[]) => {
    for (const field of fields) {
      const value = stats?.[side][field];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return { value, source: runOpts?.statsFieldSources?.[side]?.[field] ?? null };
      }
    }
    return { value: null, source: null };
  };
  const homeXgSource = stats?.home.xg != null
    ? runOpts?.statsFieldSources?.home.xg ?? null
    : sourceForContext("homeXG");
  const awayXgSource = stats?.away.xg != null
    ? runOpts?.statsFieldSources?.away.xg ?? null
    : sourceForContext("awayXG");
  const homeXgValue = realHomeXG;
  const awayXgValue = realAwayXG;
  const homeXga = observedStat("home", ["xga"]);
  const awayXga = observedStat("away", ["xga"]);
  // These dashboard fields are averages, not raw match counts. Goals scored
  // uses the explicitly averaged last-five form field; canonical `goals` and
  // `goalsConceded` may be a single-match score, so they are not substituted.
  const homeGf = enrichment?.data.homeAvgGoalsLast5 != null
    ? { value: enrichment.data.homeAvgGoalsLast5, source: sourceForContext("homeAvgGoalsLast5") }
    : { value: null, source: null };
  const awayGf = enrichment?.data.awayAvgGoalsLast5 != null
    ? { value: enrichment.data.awayAvgGoalsLast5, source: sourceForContext("awayAvgGoalsLast5") }
    : { value: null, source: null };
  const homeGa = { value: null, source: null };
  const awayGa = { value: null, source: null };
  const homeSot = observedStat("home", ["shotsOnTarget"]);
  const awaySot = observedStat("away", ["shotsOnTarget"]);
  const homeCorners = observedStat("home", ["avgCornersPerGame"]);
  const awayCorners = observedStat("away", ["avgCornersPerGame"]);
  const homeCards = observedStat("home", ["avgCardsPerGame"]);
  const awayCards = observedStat("away", ["avgCardsPerGame"]);
  const homeFouls = observedStat("home", ["fouls"]);
  const awayFouls = observedStat("away", ["fouls"]);
  const homePossession = observedStat("home", ["possession"]);
  const awayPossession = observedStat("away", ["possession"]);
  const oddsProbabilities = deViggedFixtureOdds(fixture.odds);
  const marketOddsSource = oddsProbabilities
    ? fixture.odds?.provider?.trim() || null
    : null;
  const deepStatsProvenance: Partial<Record<DeepStatsValueKey, DeepStatsProvenance>> = {};
  const addDeepStatProvenance = (
    key: DeepStatsValueKey,
    value: number | null,
    source: string | null,
    basis: DeepStatsProvenance["basis"] = "reported-stat",
  ) => {
    if (value !== null && source) deepStatsProvenance[key] = { source, basis };
  };
  addDeepStatProvenance("homeXg", homeXgValue, homeXgSource);
  addDeepStatProvenance("awayXg", awayXgValue, awayXgSource);
  addDeepStatProvenance("homeXga", homeXga.value, homeXga.source);
  addDeepStatProvenance("awayXga", awayXga.value, awayXga.source);
  addDeepStatProvenance(
    "homeGfAvg", homeGf.value, homeGf.source,
    enrichment?.data.homeAvgGoalsLast5 != null ? "team-form" : "reported-stat",
  );
  addDeepStatProvenance(
    "awayGfAvg", awayGf.value, awayGf.source,
    enrichment?.data.awayAvgGoalsLast5 != null ? "team-form" : "reported-stat",
  );
  addDeepStatProvenance("homeGaAvg", homeGa.value, homeGa.source);
  addDeepStatProvenance("awayGaAvg", awayGa.value, awayGa.source);
  addDeepStatProvenance("homeSotAvg", homeSot.value, homeSot.source);
  addDeepStatProvenance("awaySotAvg", awaySot.value, awaySot.source);
  addDeepStatProvenance("homeCornersAvg", homeCorners.value, homeCorners.source, "team-average");
  addDeepStatProvenance("awayCornersAvg", awayCorners.value, awayCorners.source, "team-average");
  addDeepStatProvenance("homeCardsAvg", homeCards.value, homeCards.source, "team-average");
  addDeepStatProvenance("awayCardsAvg", awayCards.value, awayCards.source, "team-average");
  addDeepStatProvenance("homeFoulsAvg", homeFouls.value, homeFouls.source);
  addDeepStatProvenance("awayFoulsAvg", awayFouls.value, awayFouls.source);
  addDeepStatProvenance("homePossessionPct", homePossession.value, homePossession.source);
  addDeepStatProvenance("awayPossessionPct", awayPossession.value, awayPossession.source);

  const homeGoalInput = realHomeXG != null ? "reported xG"
    : hGf5 != null ? "reported last-five goals average"
    : "league prior only (no team-specific goal evidence)";
  const awayGoalInput = realAwayXG != null ? "reported xG"
    : aGf5 != null ? "reported last-five goals average"
    : "league prior only (no team-specific goal evidence)";
  const deepStats: DeepStatsVector = {
    provenance: deepStatsProvenance,
    marketOddsSource,
    homeXg: homeXgValue,
    awayXg: awayXgValue,
    homeXga: homeXga.value,
    awayXga: awayXga.value,
    homeGfAvg: homeGf.value,
    homeGaAvg: homeGa.value,
    awayGfAvg: awayGf.value,
    awayGaAvg: awayGa.value,
    homeSotAvg: homeSot.value,
    awaySotAvg: awaySot.value,
    homeCornersAvg: homeCorners.value,
    awayCornersAvg: awayCorners.value,
    homeCardsAvg: homeCards.value,
    awayCardsAvg: awayCards.value,
    homeFoulsAvg: homeFouls.value,
    awayFoulsAvg: awayFouls.value,
    homePossessionPct: homePossession.value,
    awayPossessionPct: awayPossession.value,
    marketHomeProb: oddsProbabilities ? Math.round(oddsProbabilities.home * 100) : null,
    marketDrawProb: oddsProbabilities ? Math.round(oddsProbabilities.draw * 100) : null,
    marketAwayProb: oddsProbabilities ? Math.round(oddsProbabilities.away * 100) : null,
    sources: enrichmentSources(
      enrichment,
      realMarketPrices,
      stats,
      runOpts?.statsFieldSources,
      contextFieldSources,
      marketOddsSource,
      modelBaselineFamilies,
    ),
    matchContext: {
      tactics: `Goal-model inputs: home ${homeGoalInput}; away ${awayGoalInput}. Model-implied home win probability ${(homeWin * 100).toFixed(0)}% (not an observed possession statistic).`,
      importance: `League fixture — ${fixture.leagueName}. Model total-goals rate λ=${expTotal.toFixed(2)}; any league baseline is not team-specific evidence.`,
      playerMatchups: `Reported shots on target: ${fixture.home.name} ${homeSot.value ?? "not reported"}; ${fixture.away.name} ${awaySot.value ?? "not reported"}. Missing saves/SOT are not substituted in this dashboard.`,
      biasStatement: "Observed statistics remain unavailable when no provider reports them. League priors may be used as model-only baselines and are not represented as team-specific evidence; bookmaker odds and EV are shown only when real quotes exist.",
    },
  };

  const statsProviderNames = [...new Set([
    ...(stats?.metadata.sources ?? []),
    ...Object.values(runOpts?.statsFieldSources?.home ?? {}),
    ...Object.values(runOpts?.statsFieldSources?.away ?? {}),
  ])];
  const contextProviderNames = [...new Set([
    ...Object.values(enrichment?.fieldSources ?? {}),
    ...Object.values(runOpts?.contextFieldSources ?? {}),
  ])];
  const dataSourceDescriptions = [
    enrichment || contextProviderNames.length
      ? `match context (${contextProviderNames.join(" + ") || "provider not reported"})`
      : null,
    statsProviderNames.length ? `canonical stats (${statsProviderNames.join(" + ")})` : null,
  ].filter((description): description is string => description !== null);

  const calibrationNotes: string[] = [
    `Goal model: Poisson λ total=${expTotal.toFixed(2)}; home input=${homeGoalInput}; away input=${awayGoalInput}. League baselines are model-only, not team-specific evidence.`,
    ...(modelBaselineFamilies.length
      ? [`LOW CONFIDENCE / RANKING ONLY: league model baselines used for ${modelBaselineFamilies.join(", ")}; these are not team-specific evidence or betting approval.`]
      : []),
    `${markets.length} markets generated across 18 families`,
    `${qualified.length} qualified (hitRate ≥ 50%), ${rejected.length} rejected`,
    `Confidence intervals: 90% Wilson on ${evidenceSamples} observed match(es)${evidenceSamples ? "" : " — no sample size available, interval not widened"}`,
    `Observed inputs: ${dataSourceDescriptions.join(" + ") || "ESPN fixture identity only"}; model-only fallbacks are distinguished from provider data.`,
    ...(goalRateUsesLeaguePrior
      ? ["Goal-data limitation: at least one team lacks reported xG and a recent-goals average; the league baseline is not team-specific evidence, so picks are low-confidence/rank-only."]
      : []),
    ...(enrichment
      ? [
          `Enrichment provided: ${DATA_FIELDS.filter((f) => enrichment.data[f] !== null).join(", ") || "none"}`,
          `Enrichment missing (factor weights redistributed): ${DATA_FIELDS.filter((f) => enrichment.data[f] === null).join(", ") || "none"}`,
        ]
      : []),
    ...(realHomeXG != null || realAwayXG != null
      ? [`Reported xG: home ${realHomeXG?.toFixed(2) ?? "n/a"} (${homeXgSource ?? "source not reported"}); away ${realAwayXG?.toFixed(2) ?? "n/a"} (${awayXgSource ?? "source not reported"}).`]
      : []),
    `Model 1X2 probabilities: H${Math.round(homeWin * 100)}% D${Math.round(draw * 100)}% A${Math.round(awayWin * 100)}% (not bookmaker-implied probabilities).`,
    ...(oddsProbabilities
      ? [`De-vigged bookmaker 1X2 probabilities${marketOddsSource ? ` from ${marketOddsSource}` : " (provider not reported)"}: H${Math.round(oddsProbabilities.home * 100)}% D${Math.round(oddsProbabilities.draw * 100)}% A${Math.round(oddsProbabilities.away * 100)}%.`]
      : ["No complete 1X2 bookmaker quote reported; bookmaker-implied probabilities remain unavailable."]),
    `Bookmaker prices: ${pricedMarketCount}/${markets.length} generated markets matched to actual provider quotes; unpriced markets have no marketOdds, valueEdge, or Kelly estimate.`,
    ...(runOpts?.marketOddsAttempts?.length
      ? [`Odds provider trace: ${runOpts.marketOddsAttempts.map((attempt) => `${attempt.source}=${attempt.status} (${attempt.detail})`).join(" | ")}`]
      : []),
    ...(runOpts?.statsSourceAttempts?.length
      ? [`Stats provider trace: ${runOpts.statsSourceAttempts.map((attempt) => `${attempt.source}=${attempt.status} (${attempt.fields} fields${attempt.reason ? `; ${attempt.reason}` : ""})`).join(" | ")}`]
      : []),
    ...(runOpts?.statsSourceCacheHit
      ? ["Stats provider trace: cached canonical merge reused; no provider calls made in this request."]
      : []),
    `Ranked by balanced 12-factor composite (deep-analysis/data-mesh/stats/tactical/importance/pvp-form/deep-vector/zero-bias/form/conditional-λ/poisson/states-filled) with dynamic weight redistribution — unavailable factors are excluded and remaining weights rescaled to Σ=100% (no neutral stand-ins)`,
    ...(selection.registryFallback
      ? ["Full-registry ranking fallback used: normal qualification gates returned no picks. Fallback entries retain their original rejection/verifiability flags and are rank-only, not betting approval."]
      : []),
    top1[0]
      ? `Pinned Top-1: ${top1[0].name} · ${top1[0].selection}`
      : (selection.skipped ?? "No Top-1 — match skipped or no eligible market"),
  ];

  // Surface the multi-factor ranking breakdown + any logged data gaps.
  if (selection.rankingNotes?.length) {
    calibrationNotes.push(
      "12-factor ranking (DSA=Deep statistical analysis, ADM=All data mesh, S=Stats, " +
      "TA=Tactical analysis, MI=Match importance, PVP=Player vs player forms, " +
      "DSV=Deep statistical vector, ZB=Zero bias, F=Form, Cλ=Conditional λ values, " +
      "P=Poisson, SSF=Statistics all states filled):",
    );
    for (const note of selection.rankingNotes) calibrationNotes.push(`  ${note}`);
  }
  if (selection.weightLog?.length) {
    calibrationNotes.push("Dynamic weight redistribution:");
    for (const note of selection.weightLog) calibrationNotes.push(`  ${note}`);
  }
  if (selection.gaps?.length) {
    calibrationNotes.push(`Ranking data gaps: ${selection.gaps.join(" · ")}`);
  }

  // ── Confidence gate — notes + per-match monitoring log ────────────────────
  if (confidence) {
    calibrationNotes.push(
      `Match confidence: ${confidence.scorePct.toFixed(1)}% (${confidence.level}) — ` +
      `threshold ${(confidence.threshold * 100).toFixed(0)}%, policy '${confidence.policy}', ` +
      `action '${confidence.action}' → ${confidence.picksReturned} pick(s) returned`,
    );
    calibrationNotes.push(
      "Confidence components (calibration 50% / factor coverage 30% / source priority 20%):",
    );
    for (const reason of confidence.reasons) calibrationNotes.push(`  ${reason}`);
    if (confidence.lowConfidence) {
      calibrationNotes.push(
        confidence.action === "skipped"
          ? `LOW CONFIDENCE — match skipped by the gate: the engine is not confident enough to bet it.`
          : confidence.action === "reduced"
            ? `LOW CONFIDENCE — pick count reduced to the safest ${confidence.picksReturned} to protect the hit rate.`
            : confidence.action === "registry-fallback"
              ? `LOW CONFIDENCE — ${confidence.picksReturned} registry markets are ranked for visibility only; do not treat them as betting approval.`
              : `LOW CONFIDENCE — full Top-${confidence.picksReturned} returned with a warning flag for the UI.`,
      );
    }

    console.log(
      `[oracle][confidence] ${fixture.home.name} vs ${fixture.away.name} ` +
      `(${fixture.leagueSlug} ${fixture.date.slice(0, 10)}) → ${confidence.scorePct.toFixed(1)}% ` +
      `${confidence.level} | picks ${confidence.picksReturned} | action ${confidence.action} | ` +
      `cal ${(confidence.avgCalibration * 100).toFixed(1)}% | ` +
      `factors ${confidence.avgFactorsAvailable.toFixed(1)}/${confidence.totalFactors}` +
      `${confidence.missingFactors.length ? ` (missing: ${confidence.missingFactors.join(",")})` : ""} | ` +
      `source ${confidence.sourceTier}:${confidence.sources.join("+") || "n/a"} | ` +
      `backfill ${confidence.backfillPicks}`,
    );
  }

  // Verification for post-match
  let hitCount = 0, evaluatedCount = 0;
  if (isPost) {
    for (const m of top10) {
      if (m.outcome === "HIT" || m.outcome === "MISS") {
        evaluatedCount++;
        if (m.outcome === "HIT") hitCount++;
      }
    }
  }

  // Build numeric lambdas map (new EngineResult shape)
  const lambdasNum: Record<string, number> = {
    "λ Home Goals":    parseFloat(expHG.toFixed(3)),
    "λ Away Goals":    parseFloat(expAG.toFixed(3)),
    "λ Home Corners":  parseFloat(expHCorners.toFixed(3)),
    "λ Away Corners":  parseFloat(expACorners.toFixed(3)),
    "λ Home Cards":    parseFloat(expHCards.toFixed(3)),
    "λ Away Cards":    parseFloat(expACards.toFixed(3)),
    "λ Home SOT":      parseFloat(expHSot.toFixed(3)),
    "λ Away SOT":      parseFloat(expASot.toFixed(3)),
    "λ Total Shots":   parseFloat((expHShots + expAShots).toFixed(3)),
  };

  const sourceCompleteness = enrichmentCompleteness(enrichment, stats);
  const dataCompletenessScore = modelBaselineFamilies.length
    ? Math.min(sourceCompleteness, 59)
    : sourceCompleteness;
  const lockedMatch: import("./types").LockedMatchObject = {
    homeTeam:              fixture.home.name,
    awayTeam:              fixture.away.name,
    venue:                 fixture.venue ?? (fixture.neutralSite ? "Neutral Venue" : `${fixture.home.name} (Home)`),
    venueType:             fixture.neutralSite ? "NEUTRAL" : "HOME",
    date:                  fixture.date.slice(0, 10),
    timeUtc:               new Date(fixture.date).toISOString().slice(11, 16) + " UTC",
    tournamentStage:       "League Match",
    refereeName:           "Not reported by feed",
    weatherForecast:       "No weather feed integrated",
    keyInjuryFlags:        [],
    dataCompletenessScore,
    fallbackMode:          modelBaselineFamilies.length > 0 || sourceCompleteness < 60,
  };

  const predictInput: import("./types").PredictInput = {
    match:  `${fixture.home.name} vs ${fixture.away.name}`,
    league: fixture.leagueName,
    date:   fixture.date.slice(0, 10),
    auto:   true,
  };

  return {
    match:    lockedMatch,
    input:    predictInput,
    lambdas:  lambdasNum,
    deepStats,
    agents:   [],
    markets,
    ...(runOpts?.marketOddsAttempts?.length
      ? { marketOddsAttempts: runOpts.marketOddsAttempts.map((attempt) => ({ ...attempt })) }
      : {}),
    ...(runOpts?.marketWing
      ? { marketWing: structuredClone(runOpts.marketWing) }
      : {}),
    ...(runOpts?.statsFieldSources
      ? { fieldSources: cloneStatFieldSources(runOpts.statsFieldSources) }
      : {}),
    ...(runOpts?.statsFieldLifecycle
      ? { statsFieldLifecycle: structuredClone(runOpts.statsFieldLifecycle) }
      : {}),
    ...(Object.keys(contextFieldSources).length
      ? { contextFieldSources: { ...contextFieldSources } }
      : {}),
    ...(runOpts?.statsSourcePriority
      ? { statsSourcePriority: [...runOpts.statsSourcePriority] }
      : {}),
    ...(runOpts?.statsSourceAttempts
      ? { statsSourceAttempts: runOpts.statsSourceAttempts.map((attempt) => ({ ...attempt })) }
      : {}),
    ...(runOpts?.statsSourceCacheHit !== undefined
      ? { statsSourceCacheHit: runOpts.statsSourceCacheHit }
      : {}),
    top1,
    top3,
    top5,
    top10,
    registryFallback: selection.registryFallback ?? false,
    safeMode,
    ultraSafe,
    rejected,
    totalMarkets:    markets.length,
    qualifiedMarkets: qualified.length,
    familyCounts,
    calibrationNotes,
    generatedAt: new Date().toISOString(),
    hitCount,
    evaluatedCount,
    // Confidence gate output — lets the UI warn (or hide) low-confidence matches.
    confidence,
    lowConfidence: Boolean(
      confidence?.lowConfidence || modelBaselineFamilies.length > 0 || selection.registryFallback,
    ),
  };
}

/**
 * Match a team name against a football-data.org standings row.
 * Fuzzy: exact normalized match, substring containment, or significant-word overlap.
 */
function tableInfoFor(
  teamName: string,
  rows: Array<{ position: number; team: string }>,
): TeamTableInfo | undefined {
  if (!rows.length) return undefined;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const target = norm(teamName);
  const stop = new Set(["fc", "cf", "afc", "sc", "club", "de", "the", "and"]);
  const words = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9\s]/g, "").split(/\s+/).filter((w) => w.length > 3 && !stop.has(w));

  const hit =
    rows.find((r) => {
      const t = norm(r.team);
      return t === target || t.includes(target) || target.includes(t);
    })
    ?? rows.find((r) => {
      const a = words(teamName);
      const b = words(r.team);
      return a.some((w) => b.includes(w));
    });

  return hit ? { position: hit.position, leagueSize: rows.length } : undefined;
}

/**
 * Async oracle entry — the full multi-source pipeline:
 *
 *   1. The legacy context mesh and canonical stats capability registry run
 *      independently, alongside bookmaker-quote enrichment; a null/empty
 *      result from one path never short-circuits the others.
 *   2. The match is unrankable only when neither the context mesh nor the
 *      canonical stats mesh contributes a usable real field. League priors
 *      may inform a clearly labeled model fallback but never become reported
 *      team statistics or substitute for source-backed selector inputs.
 *   3. League standings (football-data.org) are resolved for title-race /
 *      relegation stakes on top of the source-provided table positions.
 *   4. runOracle() ranks the available market registry and the selector's
 *      full-registry fallback remains explicitly rank-only, never approval.
 *   5. The match-level confidence gate scores the resulting pick set and its
 *      provenance; low-evidence goal-rate fallbacks are separately surfaced.
 */
export interface OracleStatsOptions {
  /**
   * Override the stats source priority for this run — used by the backfill job
   * to try GitHub datasets (StatsBomb / football-catalogs /
   * schochastics/football-data) FIRST, since live APIs rarely serve old matches.
   */
  statsPriority?: string[];
  rankingMode?: RankingMode;
}

/** Run the Universal Ask provider adapters and keep lifecycle + source trace. */
async function fetchOracleStats(
  fixture: FixtureLite,
  opts?: OracleStatsOptions,
): Promise<OracleStatsFetchResult> {
  const query = {
    leagueSlug: fixture.leagueSlug,
    eventId: fixture.id,
    homeTeam: fixture.home.name,
    awayTeam: fixture.away.name,
    date: fixture.date,
    state: fixture.state,
  };
  try {
    return await fetchOrchestratedStats(query, {
      ...(opts?.statsPriority?.length ? { priority: opts.statsPriority } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[oracle][stats] Universal Ask failed for ${fixture.home.name} vs ${fixture.away.name}: ${detail}`);
    return {
      stats: null,
      cacheKey: `stats:${query.leagueSlug}:${query.eventId}${query.state ? `:${query.state}` : ""}`,
      attempts: [{
        source: "Oracle orchestrator",
        status: "error",
        fields: 0,
        detail,
        reason: "orchestrator-failed",
        http: [],
      }],
      fieldSources: { home: {}, away: {} },
      lifecycle: {},
      requested_fields: [],
      version: 2,
      initial_deadline_expired: false,
      from_cache: false,
    };
  }
}

function oracleStatsPriority(opts?: OracleStatsOptions): string[] {
  return oracleSourcePriority(opts?.statsPriority);
}

function cloneStatFieldSources(fieldSources: StatsFieldSources): StatsFieldSources {
  return { home: { ...fieldSources.home }, away: { ...fieldSources.away } };
}

function sanitizeStatAttempts(attempts: StatsFetchResult["attempts"]): StatisticalSourceAttempt[] {
  // Provider `detail` and `http` entries can contain request URLs or exception
  // text; expose only stable status/reason/field counts on the Oracle payload.
  return attempts.map(({ source, status, fields, reason }) => ({
    source,
    status,
    fields,
    ...(reason ? { reason } : {}),
  }));
}

interface OracleMarketOdds {
  odds: OddsInfo | null;
  marketPrices: RealMarketPrice[];
  attempts: MarketOddsAttempt[];
  marketWing: MarketWingResult;
}

function marketWingPrices(quotes: readonly MarketWingQuote[]): RealMarketPrice[] {
  return quotes.flatMap((quote) => quote.currentDecimal !== null && quote.currentDecimal > 1
    ? [{
        source: quote.source,
        bookmaker: quote.bookmaker,
        marketLabel: quote.marketLabel,
        selection: quote.selection,
        line: quote.line,
        decimalOdds: quote.currentDecimal,
      }]
    : []);
}

function marketWingOneXTwo(quotes: readonly MarketWingQuote[]): OddsInfo | null {
  const sides = new Map<string, { odds: number; source: string }>();
  for (const quote of quotes) {
    if (quote.marketLabel !== "h2h" || quote.line !== null || quote.currentDecimal === null) continue;
    const side = quote.selection.toLowerCase();
    if (!["home", "draw", "away"].includes(side)) continue;
    const key = side === "home" ? "homeML" : side === "draw" ? "drawML" : "awayML";
    const existing = sides.get(key);
    if (!existing || quote.currentDecimal > existing.odds) {
      sides.set(key, { odds: quote.currentDecimal, source: quote.source });
    }
  }
  if (sides.size === 0) return null;
  const providers = [...new Set([...sides.values()].map(({ source }) => source))];
  return {
    homeML: americanOddsFromDecimal(sides.get("homeML")?.odds ?? Number.NaN),
    drawML: americanOddsFromDecimal(sides.get("drawML")?.odds ?? Number.NaN),
    awayML: americanOddsFromDecimal(sides.get("awayML")?.odds ?? Number.NaN),
    provider: providers.join(" + "),
  };
}

function marketWingAttempts(result: MarketWingResult): MarketOddsAttempt[] {
  return result.attempts.map(({ source, status, detail }) => ({
    source,
    status,
    detail,
  }));
}

/** Market quotes are fetched only for upcoming fixtures; failures never block ranking. */
async function fetchOracleMarketOdds(fixture: FixtureLite): Promise<OracleMarketOdds> {
  const marketWingPromise = fetchMarketWingOdds(fixture);
  const kickoff = Date.parse(fixture.date);
  if (fixture.state !== "pre" || !Number.isFinite(kickoff) || kickoff <= Date.now()) {
    const detail = "current bookmaker prices are restricted to future pre-match fixtures";
    const marketWing = await marketWingPromise;
    return {
      odds: fixture.odds ?? null,
      marketPrices: [],
      attempts: [
        ...["The Odds API", "API-Football", "Bzzoiro"].map((source) => ({
          source,
          status: "skipped" as const,
          detail,
        })),
        ...marketWingAttempts(marketWing),
      ],
      marketWing,
    };
  }
  try {
    const [result, marketWing] = await Promise.all([
      fetchRealMatchEnrichment(fixture, fixture.odds ?? null, {
        needXg: false,
        needOdds: true,
        includeMarketPrices: true,
      }),
      marketWingPromise,
    ]);
    const marketWingOdds = marketWingOneXTwo(marketWing.quotes);
    const odds = marketWingOdds ? mergeMarketOdds(result.odds, marketWingOdds) : result.odds;
    return {
      odds,
      marketPrices: [...result.marketPrices, ...marketWingPrices(marketWing.quotes)],
      attempts: [
        ...result.attempts
          .filter((attempt) => attempt.field === "odds")
          .map(({ source, status, detail }) => ({ source, status, detail })),
        ...marketWingAttempts(marketWing),
      ],
      marketWing,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[oracle][odds] market price enrichment failed for ${fixture.home.name} vs ${fixture.away.name}: ${detail}`);
    const marketWing = await marketWingPromise;
    const marketWingOdds = marketWingOneXTwo(marketWing.quotes);
    return {
      odds: marketWingOdds
        ? mergeMarketOdds(fixture.odds ?? null, marketWingOdds)
        : fixture.odds ?? null,
      marketPrices: marketWingPrices(marketWing.quotes),
      attempts: [
        { source: "Odds enrichment", status: "error", detail: "market price enrichment failed" },
        ...marketWingAttempts(marketWing),
      ],
      marketWing,
    };
  }
}

function hasUsableCanonicalStats(stats: CanonicalMatchStats | null): boolean {
  if (!stats) return false;
  return [...Object.values(stats.home), ...Object.values(stats.away)].some((value) =>
    value !== null && value !== undefined &&
    (typeof value !== "number" || (Number.isFinite(value) && value >= 0)) &&
    (typeof value !== "string" || value.trim().length > 0),
  );
}

function hasUsableContextData(enrichment: EnrichmentOutcome | null): boolean {
  if (!enrichment) return false;
  return DATA_FIELDS.some((field) => hasUsableContextValue(enrichment.data[field]));
}

interface OracleSourceBundle {
  enrichment: EnrichmentOutcome | null;
  statsTrace: OracleStatsFetchResult;
  marketOdds: OracleMarketOdds;
}

/** Fetch the independent source meshes concurrently; one empty/failing mesh
 * must never short-circuit another source path. */
async function fetchOracleSources(
  fixture: FixtureLite,
  opts?: OracleStatsOptions,
): Promise<OracleSourceBundle> {
  const contextPromise = fetchExternalMatchData(fixture).catch((error): null => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[oracle][context] match enrichment failed for ${fixture.home.name} vs ${fixture.away.name}: ${detail}`);
    return null;
  });
  const statsPromise = fetchOracleStats(fixture, opts);
  const oddsPromise = fetchOracleMarketOdds(fixture);
  const [enrichment, statsTrace, marketOdds] = await Promise.all([
    contextPromise,
    statsPromise,
    oddsPromise,
  ]);
  return { enrichment, statsTrace, marketOdds };
}

export async function runOracleWithStandings(
  fixture: FixtureLite,
  opts?: OracleStatsOptions,
): Promise<OracleResult | null> {
  // Run the legacy context, canonical statistics, and bookmaker quote meshes
  // independently. A null/empty context response is not a reason to skip the
  // canonical capability registry.
  const { enrichment, statsTrace, marketOdds } = await fetchOracleSources(fixture, opts);
  const stats = statsTrace.stats;
  if (!hasUsableContextData(enrichment) && !hasUsableCanonicalStats(stats)) {
    console.error(`[oracle] no usable real context or canonical stats for ${fixture.home.name} vs ${fixture.away.name}; no ranking generated`);
    return null;
  }

  // ── Step 3: standings for match-importance (best-effort, fail-soft) ──────
  let tables: TableContext | undefined;
  try {
    const rows = await getStandings(fixture.leagueSlug);
    if (rows.length) {
      tables = {
        home: tableInfoFor(fixture.home.name, rows),
        away: tableInfoFor(fixture.away.name, rows),
      };
    }
  } catch {
    // Standings unavailable — importance uses the aggregator's table positions
    // or is excluded with its weight redistributed by the selector.
  }

  // ── Step 4: rank with every real contribution and retain both traces ────
  const pricedFixture = { ...fixture, odds: marketOdds.odds };
  return runOracle(pricedFixture, tables, enrichment, stats, {
    rankingMode: opts?.rankingMode,
    marketPrices: marketOdds.marketPrices,
    marketOddsAttempts: marketOdds.attempts,
    marketWing: marketOdds.marketWing,
    statsFieldSources: cloneStatFieldSources(statsTrace.fieldSources),
    statsFieldLifecycle: statsTrace.lifecycle,
    statsSourcePriority: oracleStatsPriority(opts),
    statsSourceAttempts: sanitizeStatAttempts(statsTrace.attempts),
    statsSourceCacheHit: statsTrace.from_cache && statsTrace.stats !== null,
  });
}

/**
 * Async oracle entry for write paths that persist ONE ROW PER RANKING MODE.
 *
 * Runs the same multi-source pipeline as `runOracleWithStandings` — but the
 * expensive external fetches (enrichment, standings, canonical stats) happen
 * ONCE per fixture, and the CPU-bound `runOracle` then runs once per ranking
 * mode. Returns one OracleResult per mode (map is empty when the fixture is
 * unplayable — same contract as the single-mode variant returning null).
 */
export async function runOracleAllModesWithStandings(
  fixture: FixtureLite,
  opts?: OracleStatsOptions,
): Promise<Map<RankingMode, OracleResult>> {
  const out = new Map<RankingMode, OracleResult>();

  // Fetch context, canonical stats, and odds independently. Continue whenever
  // either real context or canonical stats contributes at least one field.
  const { enrichment, statsTrace, marketOdds } = await fetchOracleSources(fixture, opts);
  const stats = statsTrace.stats;
  if (!hasUsableContextData(enrichment) && !hasUsableCanonicalStats(stats)) return out;

  // ── Step 3: standings for match-importance (best-effort, fail-soft) ──────
  let tables: TableContext | undefined;
  try {
    const rows = await getStandings(fixture.leagueSlug);
    if (rows.length) {
      tables = {
        home: tableInfoFor(fixture.home.name, rows),
        away: tableInfoFor(fixture.away.name, rows),
      };
    }
  } catch {
    // Standings unavailable — importance uses the aggregator's table positions
    // or is excluded with its weight redistributed by the selector.
  }

  // ── Step 4: one ranking pass per mode over the shared fetch results ──────
  const pricedFixture = { ...fixture, odds: marketOdds.odds };
  for (const mode of ALL_RANKING_MODES) {
    out.set(mode, runOracle(pricedFixture, tables, enrichment, stats, {
      rankingMode: mode,
      marketPrices: marketOdds.marketPrices,
      marketOddsAttempts: marketOdds.attempts,
      marketWing: marketOdds.marketWing,
      statsFieldSources: cloneStatFieldSources(statsTrace.fieldSources),
      statsFieldLifecycle: statsTrace.lifecycle,
      statsSourcePriority: oracleStatsPriority(opts),
      statsSourceAttempts: sanitizeStatAttempts(statsTrace.attempts),
      statsSourceCacheHit: statsTrace.from_cache && statsTrace.stats !== null,
    }));
  }
  return out;
}

