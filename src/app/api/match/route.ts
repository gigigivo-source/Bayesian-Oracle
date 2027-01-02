import { db } from "@/db";
import { and, eq, isNull } from "drizzle-orm";
import { performanceLog, predictions, valueBetLog } from "@/db/schema";
import { fetchScoreboard, fetchSummary, type FixtureLite } from "@/lib/espn";
import type { RankingMode } from "@/lib/engine/selector";
import { ALL_RANKING_MODES, resolveRankingMode, selectTop1Lock } from "@/lib/engine/selector";
import {
  loadRealEngineInputs,
  runEngineFromRealWithProfiles,
  evaluateFinishedMatch,
  type RealEngineInputs,
} from "@/lib/engine";
import { findValueBets, type BookmakerOdds, type ValueBet } from "@/lib/engine/value";
import { canCapturePreMatchForecast, isFinishedOrPastKickoff } from "@/lib/performance/provenance";
import { loadFrozenMatchSources, type FrozenMatchSource } from "@/lib/performance/frozenMatchSnapshot";
import { captureRankingForecast } from "@/lib/performance/forecastCapture";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { scheduleEnsureSettled } from "@/app/api/cron/settle/ensureSettled";
import { LEAGUE_MAP } from "@/lib/leagues";
import { canonicalLeagueSlug } from "@/lib/leaguePriority";
import { fetchTheOddsApiBookPrices } from "@/lib/theOddsApiMarket";
import type { MarketBookPrice } from "@/lib/market-odds";
import { withoutUnsupportedDoubleChance } from "@/lib/engine/unsupportedMarkets";
import { commonBookmakerName } from "@/lib/engine/accumulatorPricing";
import { captureError, withMonitoring } from "@/lib/monitoring";
import { simulateMatch } from "@/lib/data/monteCarlo";
import { getRhoForLeague } from "@/lib/data/dixonColes";
import type { DeepStatsVector, PickOutcome } from "@/lib/engine/types";
import { provisionalMarkets } from "@/lib/engine/degradation";
import { MATCH_STAT_FIELDS, nonNullFieldCount, type StatKey } from "@/lib/data/types";
import {
  currentDiagnosticMode,
  diagnosticDatabaseClient,
  diagnosticModeFromRequest,
  isDiagnosticReadOnly,
  recordDiagnosticBackgroundObservation,
  recordDiagnosticObservation,
  suppressDiagnosticWrite,
  withDiagnosticLabel,
} from "@/lib/diagnosticReadOnly";

export const dynamic = "force-dynamic";
// The canonical source walk may include 10s pre-match history adapters and
// their preceding waves; allow the route to finish within its explicit 20s
// stats budget instead of the platform's shorter default request window.
export const maxDuration = 60;

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";
const ESPN_DIRECT_REQUEST_TIMEOUT_MS = 8_000;

/**
 * Timed JSON fetch for the route's ESPN enrichment calls. Keep caller-provided
 * Next.js fetch options (notably `next.revalidate`) intact while the AbortSignal
 * bounds both response headers and body parsing. The shared no-store helper is
 * intentionally not used here because these two requests rely on Next's cache.
 */
async function fetchEspnJsonWithTimeout<T>(
  url: string,
  init: RequestInit & { next?: { revalidate?: number } },
): Promise<T | null> {
  const controller = new AbortController();
  const operation = (async (): Promise<T | null> => {
    try {
      const response = await fetch(url, {
        ...init,
        ...(isDiagnosticReadOnly() ? { cache: "no-store" as const, next: undefined } : {}),
        signal: controller.signal,
      });
      if (!response.ok) return null;
      return await response.json() as T;
    } catch {
      return null;
    }
  })();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timeoutHandle = setTimeout(() => {
      controller.abort();
      if (isDiagnosticReadOnly()) {
        recordDiagnosticBackgroundObservation({
          label: "espn-route",
          reason: "timeout",
          timeoutMs: ESPN_DIRECT_REQUEST_TIMEOUT_MS,
        }, operation);
      }
      resolve(null);
    }, ESPN_DIRECT_REQUEST_TIMEOUT_MS);
  });
  try {
    return await (isDiagnosticReadOnly() ? Promise.race([operation, deadline]) : operation);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

function decimalToAmericanOdds(decimal: number): number {
  return decimal >= 2
    ? Math.round((decimal - 1) * 100)
    : Math.round(-100 / (decimal - 1));
}

function bestBookPrice(prices: readonly MarketBookPrice[]): MarketBookPrice | null {
  return prices.reduce<MarketBookPrice | null>((best, price) => {
    if (!best) return price;
    const sum = 1 / price.home + 1 / price.draw + 1 / price.away;
    const bestSum = 1 / best.home + 1 / best.draw + 1 / best.away;
    return sum < bestSum ? price : best;
  }, null);
}

// ─── ESPN types ───────────────────────────────────────────────────────────────

interface BoxStat {
  name: string;
  displayValue: string;
}

interface EspnTeamStats {
  statistics?: BoxStat[];
}

interface EspnBoxscoreResponse {
  boxscore?: { teams?: EspnTeamStats[] };
}

interface EspnPickcenter {
  provider?:    { name?: string };
  overUnder?:   number;
  moneyline?: {
    home?: { close?: { odds?: number }; open?: { odds?: number } };
    draw?: { close?: { odds?: number }; open?: { odds?: number } };
    away?: { close?: { odds?: number }; open?: { odds?: number } };
  };
  total?: {
    over?:  { close?: { odds?: number }; open?: { odds?: number } };
    under?: { close?: { odds?: number }; open?: { odds?: number } };
  };
  pointSpread?: {
    home?: { close?: { odds?: number; line?: number } };
    away?: { close?: { odds?: number } };
  };
}

interface EspnSummaryWithPickcenter {
  pickcenter?: EspnPickcenter[];
}

// ─── Boxscore fetch ───────────────────────────────────────────────────────────

async function fetchBoxscore(
  slug: string,
  eventId: string,
): Promise<Record<string, number> | null> {
  try {
    const data = await fetchEspnJsonWithTimeout<EspnBoxscoreResponse>(
      `${ESPN_BASE}/${slug}/summary?event=${eventId}`,
      { next: { revalidate: 300 } },
    );
    if (!data) return null;
    const teams = data.boxscore?.teams;
    if (!teams || teams.length < 2) return null;

    const parse = (stats: BoxStat[]): Record<string, number> => {
      const m: Record<string, number> = {};
      for (const s of stats) {
        const value = Number.parseFloat(s.displayValue);
        if (Number.isFinite(value) && value >= 0) m[s.name] = value;
      }
      return m;
    };

    const home = parse(teams[0]?.statistics ?? []);
    const away = parse(teams[1]?.statistics ?? []);
    const fields: Array<[string, number | undefined]> = [
      ["homeGoals", home.totalGoals], ["awayGoals", away.totalGoals],
      ["homeShots", home.totalShots], ["awayShots", away.totalShots],
      ["homeSot", home.shotsOnTarget], ["awaySot", away.shotsOnTarget],
      ["homeCorners", home.wonCorners], ["awayCorners", away.wonCorners],
      ["homeCards", home.yellowCards], ["awayCards", away.yellowCards],
      ["homeFouls", home.foulsCommitted], ["awayFouls", away.foulsCommitted],
      ["homeOffsides", home.offsides], ["awayOffsides", away.offsides],
      ["homeSaves", home.saves], ["awaySaves", away.saves],
      ["homeInterceptions", home.interceptions], ["awayInterceptions", away.interceptions],
      ["homeTackles", home.totalTackles], ["awayTackles", away.totalTackles],
      ["homeClearances", home.totalClearance], ["awayClearances", away.totalClearance],
      ["homePasses", home.totalPasses], ["awayPasses", away.totalPasses],
      ["homeRedCards", home.redCards], ["awayRedCards", away.redCards],
      ["homePenaltyGoals", home.penaltyKickGoals], ["awayPenaltyGoals", away.penaltyKickGoals],
    ];
    const boxscore: Record<string, number> = {};
    for (const [key, value] of fields) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) boxscore[key] = value;
    }
    return boxscore;
  } catch {
    return null;
  }
}

// ─── Main handler ─────────────────────────────────────────────────────────────

/**
 * Parse the `?ranking=` query param. Accepts A–E, or the special "all"
 * sentinel that returns A–D plus Rank E (Vault). An omitted parameter uses the
 * configured default; an unknown explicit value is rejected instead of being
 * silently relabelled as mode B.
 */
type RankingRequest = RankingMode | "all";

/**
 * Encode the match payload to JSON text before constructing the Response.
 * Model/provider objects contain optional fields; JSON.stringify applies the
 * standard omission rules before the runtime handles the response body.
 */
function matchJsonResponse(body: unknown, status = 200): Response {
  const serialized = JSON.stringify(body);
  if (serialized === undefined) {
    throw new TypeError("Match API response could not be serialized as JSON.");
  }
  return new Response(serialized, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function parseRankingMode(req: Request): RankingRequest | null {
  try {
    const url = new URL(req.url);
    const q = url.searchParams.get("ranking");
    if (q !== null) {
      const upper = q.trim().toUpperCase();
      if (upper === "A" || upper === "B" || upper === "C" || upper === "D" || upper === "E") return upper as RankingMode;
      if (upper === "ALL") return "all";
      return null;
    }
  } catch {
    /* use configured default if the request URL cannot be parsed */
  }
  return resolveRankingMode(undefined);
}

type EngineResult = Awaited<ReturnType<typeof runEngineFromRealWithProfiles>>;
type MatchSummaryLite = Awaited<ReturnType<typeof fetchSummary>>;

/**
 * Run the engine with a request-scoped ranking mode. Never mutate
 * process.env.RANKING_MODE: concurrent requests share one Node process, while
 * the selector already accepts the mode explicitly through SelectOptions.
 */
function runEngineForMode(
  fixture: FixtureLite,
  summary: MatchSummaryLite,
  liveStats: Record<string, number> | null,
  rankingMode: RankingMode,
  inputs: RealEngineInputs,
): Promise<EngineResult> {
  return runEngineFromRealWithProfiles(fixture, summary, liveStats, rankingMode, undefined, inputs);
}

function withholdModelOnlyPicks(prediction: EngineResult, rankingMode: RankingMode): EngineResult {
  const provenance = prediction.deepStats?.provenance;
  const rawLeaderIds = prediction.top1.map((market) => market.id);
  const rawTop10Ids = prediction.top10.map((market) => market.id);
  const provisional = provisionalMarkets(prediction);
  // Advanced-source evidence is the only gate for betting-qualified Top Picks.
  // A pending lookup may coexist with qualified evidence; keep those picks, but
  // leave overall status pending. Partial/model-only results stay in the
  // informational rank-only surface. Rank E's up-to-three Vault candidates
  // remain visible there, with per-gate qualification status, never as bets.
  if (provenance?.hasUsableEvidence && provenance.advancedEvidence.qualified) {
    recordDiagnosticObservation("route.withhold", {
      rankingMode,
      withheld: false,
      rawLeaderIds,
      rawTop10Ids,
      servedLeaderIds: rawLeaderIds,
      servedTop10Ids: rawTop10Ids,
    });
    return prediction;
  }

  const reason = provenance?.reason ??
    "No usable source-backed inputs were available; model-only picks are withheld.";
  const existingRankOnlyMarkets = rankingMode === "E" && prediction.top10.length > 0
    ? prediction.top10.slice(0, 3)
    : provenance?.hasUsableEvidence
      ? prediction.rankOnlyMarkets?.length
        ? prediction.rankOnlyMarkets
        : prediction.top10.length > 0
          ? prediction.top10
          : [...prediction.markets]
              .filter((market) => !market.rejected && Number.isFinite(market.hitRate))
              .sort((a, b) => b.hitRate - a.hitRate || a.name.localeCompare(b.name))
              .slice(0, 10)
      : [];
  // Never let the generic no-data/partial-evidence fallback erase an explicitly
  // degraded A–D pick. It remains informational and is never a tracked bet.
  const provisionalIds = new Set(provisional.map((market) => market.id));
  const rankOnlyMarkets = provisional.length > 0
    ? [
        ...provisional,
        ...existingRankOnlyMarkets.filter((market) => !provisionalIds.has(market.id)),
      ].slice(0, rankingMode === "E" ? 3 : 10)
    : existingRankOnlyMarkets;
  const withheld: EngineResult = {
    ...prediction,
    lambdas: provenance?.status === "pending" || !provenance?.hasUsableEvidence ? {} : prediction.lambdas,
    scoreGrid: undefined,
    markets: [],
    top1: [],
    top3: [],
    top5: [],
    top10: [],
    rankOnlyMarkets,
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: {},
    totalMarkets: 0,
    qualifiedMarkets: 0,
    calibrationNotes: [...prediction.calibrationNotes, reason],
  };
  recordDiagnosticObservation("route.withhold", {
    rankingMode,
    withheld: true,
    reason,
    rawLeaderIds,
    rawTop10Ids,
    servedLeaderIds: withheld.top1.map((market) => market.id),
    servedTop10Ids: withheld.top10.map((market) => market.id),
    rankOnlyIds: rankOnlyMarkets.map((market) => market.id),
  });
  return withheld;
}

/**
 * Persist the full prediction, capture an eligible pre-kickoff performance
 * snapshot, and evaluate finished-match responses for display. Post-match runs
 * never create retrospective A–E performance rows. Side-effect failures are
 * logged and swallowed so they cannot fail the prediction request.
 */
async function persistAndEvaluate(
  fixture: FixtureLite,
  prediction: EngineResult,
  rankingMode: RankingMode,
  valueBets: ValueBet[] = [],
  allowPreMatchCapture = false,
): Promise<{ boxscore: Record<string, number> | null; forecastSnapshotId: number | null }> {
  // Persist/evaluate only a betting-qualified result with a settled lookup.
  // Rank-Only candidates are informational and never become tracked Top Picks.
  // The same applies to an explicitly degraded A–D fallback, even when the
  // advanced-source gate itself is qualified.
  const provenance = prediction.deepStats?.provenance;
  if (provisionalMarkets(prediction).length > 0) {
    return { boxscore: null, forecastSnapshotId: null };
  }
  if (
    !provenance?.hasUsableEvidence ||
    !provenance.advancedEvidence.qualified ||
    provenance.status === "pending"
  ) {
    return { boxscore: null, forecastSnapshotId: null };
  }
  // Finished requests still evaluate the displayed prediction, but must never
  // create a historical ranking record from final-score or match-observation
  // inputs. Only a pre-kickoff request can create the immutable report row.
  let boxscore: Record<string, number> | null = null;
  let forecastSnapshotId: number | null = null;
  const hasFinishedScore = fixture.state === "post" &&
    parseNonNegativeIntegerScore(fixture.home.score) !== null &&
    parseNonNegativeIntegerScore(fixture.away.score) !== null;
  if (isDiagnosticReadOnly()) {
    const mayCapture = allowPreMatchCapture && canCapturePreMatchForecast(fixture.state, fixture.date);
    if (mayCapture) {
      suppressDiagnosticWrite("database", "rankingForecastSnapshots.insert");
      suppressDiagnosticWrite("database", "performanceLog.insert/update");
    }
    if (mayCapture && valueBets.length > 0) {
      suppressDiagnosticWrite("database", "valueBetLog.insert");
    }
    suppressDiagnosticWrite("database", "predictions.insert");
    if (hasFinishedScore) {
      suppressDiagnosticWrite("settlement", `evaluateFinishedMatch(${fixture.id})`);
    }
    return { boxscore, forecastSnapshotId };
  }
  if (hasFinishedScore) {
    boxscore = await fetchBoxscore(fixture.leagueSlug, fixture.id);
    evaluateFinishedMatch(fixture, prediction, boxscore);
  }

  if (allowPreMatchCapture && canCapturePreMatchForecast(fixture.state, fixture.date)) {
    try {
      const capture = await captureRankingForecast({
        fixture: {
          state: fixture.state,
          eventId: fixture.id,
          kickoffAt: fixture.date,
          matchLabel: `${fixture.home.name} vs ${fixture.away.name}`,
          homeTeam: fixture.home.name,
          awayTeam: fixture.away.name,
          league: fixture.leagueName,
          leagueSlug: fixture.leagueSlug,
          competitionName: fixture.leagueName,
          matchDate: fixture.date.slice(0, 10),
        },
        rankingMode,
        prediction,
      });
      forecastSnapshotId = capture.snapshotId;
    } catch (e) {
      console.error("pre-match immutable forecast capture failed", e);
    }
  }

  // Value bets are recorded only from a pre-kickoff forecast. Post-match
  // market observations may help evaluate the displayed prediction, but may
  // not create a tracked bet or retrospective P&L.
  if (allowPreMatchCapture && canCapturePreMatchForecast(fixture.state, fixture.date) && valueBets.length > 0) {
    for (const vb of valueBets) {
      try {
        const existing = await db
          .select({ id: valueBetLog.id })
          .from(valueBetLog)
          .where(and(
            eq(valueBetLog.eventId, fixture.id),
            eq(valueBetLog.marketName, vb.market.name),
            eq(valueBetLog.selection, vb.market.selection),
            eq(valueBetLog.rankingMode, rankingMode),
            eq(valueBetLog.isPreMatch, true),
          ))
          .limit(1);
        if (existing[0]) continue;

        const stake = 10;
        await db.insert(valueBetLog).values({
          eventId:         fixture.id,
          leagueSlug:      fixture.leagueSlug,
          competitionName: fixture.leagueName,
          match:           `${fixture.home.name} vs ${fixture.away.name}`,
          matchDate:       fixture.date.slice(0, 10),
          marketName:      vb.market.name,
          selection:       vb.market.selection,
          oracleProb:      vb.oracleProbability,
          bookOdds:        vb.bookDecimalOdds,
          bookProvider:    vb.provider,
          valueEdge:       vb.valueEdge,
          kellyStake:      vb.kellyStake,
          potentialReturn: parseFloat((stake * vb.bookDecimalOdds).toFixed(2)),
          stake,
          outcome:         "pending",
          actualReturn:    null,
          pnl:             null,
          rankingMode,
          isPreMatch:       true,
        }).onConflictDoNothing();
      } catch (e) {
        console.error("value bet log failed", e);
      }
    }
  }

  // ── Persist the full prediction (all states) ─────────────────────────────────
  try {
    await db.insert(predictions).values({
      matchLabel:       `${fixture.home.name} vs ${fixture.away.name}`,
      homeTeam:         fixture.home.name,
      awayTeam:         fixture.away.name,
      league:           fixture.leagueName,
      leagueSlug:       fixture.leagueSlug,
      eventId:          fixture.id,
      rankingMode,
      forecastSnapshotId,
      matchDate:        fixture.date.slice(0, 10),
      tournamentStage:  prediction.match.tournamentStage ?? "",
      topPick:          prediction.top1[0]?.name ?? "N/A",
      topHitRate:       prediction.top1[0]?.hitRate ?? 0,
      totalMarkets:     prediction.totalMarkets,
      qualifiedMarkets: prediction.qualifiedMarkets,
      dataCompleteness: prediction.match.dataCompletenessScore,
      result:           prediction,
    });
  } catch (e) {
    console.error("persist match prediction failed", e);
  }

  return { boxscore, forecastSnapshotId };
}

/**
 * ESPN summary/pickcenter and The Odds API 1X2 prices. Bzzoiro's free
 * Double Chance feed is aggregate consensus rather than a named bookmaker, so
 * that market is withheld instead of being presented as an executable quote.
 */
async function enrichBookmakerOdds(
  fixture: FixtureLite,
  summary: MatchSummaryLite,
  espnLeagueSlug = fixture.leagueSlug,
): Promise<{
  bookOdds: BookmakerOdds | null;
  multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
}> {
  // ── Bookmaker odds — layer 1: ESPN summary ───────────────────────────────────
  let bookOdds: BookmakerOdds | null = null;
  if (summary?.odds && commonBookmakerName([summary.odds.provider]) !== null) {
    const o = summary.odds;
    bookOdds = {
      provider:  o.provider!.trim(),
      homeML:    o.homeML    ?? undefined,
      drawML:    o.drawML    ?? undefined,
      awayML:    o.awayML    ?? undefined,
      overUnder: o.overUnder ?? undefined,
      overOdds:  o.overOdds  ?? undefined,
      underOdds: o.underOdds ?? undefined,
    };
  }

  // ── Bookmaker odds — layer 2: ESPN pickcenter (richer, line history) ─────────
  try {
    const raw = await fetchEspnJsonWithTimeout<EspnSummaryWithPickcenter>(
      `${ESPN_BASE}/${espnLeagueSlug}/summary?event=${fixture.id}`,
      { next: { revalidate: 300 } },
    );
    const pc  = raw?.pickcenter?.[0];
    const provider = pc?.provider?.name?.trim() ?? "";
    if (pc && commonBookmakerName([provider]) !== null) {
      const sameBook = commonBookmakerName([bookOdds?.provider, provider]) !== null;
      bookOdds = {
        provider,
        // Only fill missing pickcenter fields from the summary when both
        // payloads identify the same bookmaker; never splice books.
        homeML:         pc.moneyline?.home?.close?.odds  ?? (sameBook ? bookOdds?.homeML : undefined),
        drawML:         pc.moneyline?.draw?.close?.odds  ?? (sameBook ? bookOdds?.drawML : undefined),
        awayML:         pc.moneyline?.away?.close?.odds  ?? (sameBook ? bookOdds?.awayML : undefined),
        overUnder:      pc.overUnder                     ?? (sameBook ? bookOdds?.overUnder : undefined),
        overOdds:       pc.total?.over?.close?.odds,
        underOdds:      pc.total?.under?.close?.odds,
        openHomeML:     pc.moneyline?.home?.open?.odds,
        openDrawML:     pc.moneyline?.draw?.open?.odds,
        openAwayML:     pc.moneyline?.away?.open?.odds,
        openOverOdds:   pc.total?.over?.open?.odds,
        openUnderOdds:  pc.total?.under?.open?.odds,
        spreadHome:     pc.pointSpread?.home?.close?.odds,
        spreadAway:     pc.pointSpread?.away?.close?.odds,
        spreadLine:     pc.pointSpread?.home?.close?.line,
      };
    }
  } catch {
    // keep whatever named bookmaker odds we already have
  }

  const oddsApiPrices = fixture.state === "pre"
    ? await fetchTheOddsApiBookPrices(
        fixture.leagueSlug,
        fixture.home.name,
        fixture.away.name,
        fixture.date,
      )
    : [];
  const multiBookOdds = oddsApiPrices.map((price) => ({
    bookmaker: price.bookmaker,
    homeOdds: price.home,
    drawOdds: price.draw,
    awayOdds: price.away,
  }));

  // If ESPN supplied only an unattributed feed/aggregate line, prefer one
  // complete named book line from The Odds API. Never mix outcomes across books.
  if (!bookOdds) {
    const best = bestBookPrice(oddsApiPrices);
    if (best && commonBookmakerName([best.bookmaker]) !== null) {
      bookOdds = {
        provider: best.bookmaker,
        homeML: decimalToAmericanOdds(best.home),
        drawML: decimalToAmericanOdds(best.draw),
        awayML: decimalToAmericanOdds(best.away),
      };
    }
  }

  return { bookOdds, multiBookOdds };
}

/** Detect value bets for a given ranking mode's market set. */
function computeValueBets(
  prediction: EngineResult,
  bookOdds: BookmakerOdds | null,
  fixture: FixtureLite,
  markets: EngineResult["markets"] = prediction.markets,
): ValueBet[] {
  if (!bookOdds || fixture.state !== "pre") return [];
  return findValueBets(
    markets,
    bookOdds,
    fixture.home.name,
    fixture.away.name,
  );
}

// ─── Top 10 Criteria + Monte Carlo response enrichment ───────────────────────

/** Predicted 1X2 outcome label surfaced by both prediction banners. */
export type PredictedWinner = "Home Win" | "Draw" | "Away Win";
export type PredictionDataQuality = "Real" | "Mixed" | "Synthetic";

export interface Top10CriteriaPrediction {
  winner: PredictedWinner | null;
  winnerProbability: number | null;
  scoreline: string | null;
  scorelineProbability: number | null;
  dataQuality: PredictionDataQuality | null;
  available: boolean;
  reason: string | null;
}

export interface MonteCarloPrediction {
  winner: PredictedWinner;
  winnerProbability: number;
  scoreline: string;
  scorelineProbability: number;
  dataQuality: PredictionDataQuality;
}

/**
 * Additive response fields. The legacy flat Monte Carlo fields are retained
 * below for cached clients; the nested objects are the explicit API contract
 * consumed by the match-detail panel.
 */
export interface MatchPredictionExtras {
  /** Omitted when the request has no usable source-backed evidence. */
  winningTeam?: PredictedWinner;
  winningTeamProbability?: number;
  expectedScoreline?: string;
  expectedScorelineProbability?: number;
  dataQuality: PredictionDataQuality;
  top10Criteria?: Top10CriteriaPrediction;
  monteCarlo?: MonteCarloPrediction;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

function finiteLambda(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.min(5, Math.max(0.05, value));
  }
  return fallback;
}

const TOP10_UNAVAILABLE_REASON = "Provider-backed evidence is below the Top-10 threshold.";

/**
 * Match OUTCOMES that cannot exist before kickoff. Including them in the
 * pre-match completeness gate makes "Real" unreachable (cleanSheet is the
 * canonical example) and was hiding otherwise-complete API-Football data.
 */
const POST_MATCH_ONLY_FIELDS = ["cleanSheet"] as const;

/**
 * Pre-match fields the Top-10 banner gate inspects. These are historical /
 * season-average inputs API-Football can supply before kickoff — the same
 * metrics the match-detail stats table displays (xG, goals, SOT, corners,
 * cards, fouls, possession). One or two optional gaps must not kill the
 * whole prediction, so the gate requires ≥ 80% of these slots (home+away).
 */
const PRE_MATCH_GATE_FIELDS: readonly StatKey[] = [
  "xg",
  "goals",
  "goalsConceded",
  "shotsOnTarget",
  "corners",
  "yellowCards",
  "fouls",
  "possession",
];

/** Fraction of applicable (pre-match or in/post) slots that must be filled. */
const TOP10_COMPLETENESS_THRESHOLD = 0.8;

interface Top10FieldInspection {
  present: number;
  total: number;
  missing: string[];
  quality: PredictionDataQuality;
  /** True when the fixture has not been played — post-match-only fields excluded. */
  preMatch: boolean;
}

function isPreMatchState(state?: "pre" | "in" | "post" | null): boolean {
  // Unknown state is treated as pre-match: cleanSheet still cannot exist, and
  // requiring it would repeat the original false-rejection.
  return state !== "in" && state !== "post";
}

/**
 * The Deep Statistics dashboard renders these values directly from the engine's
 * DeepStatsVector. Keep the gate's field lookup on that same object instead of
 * peeking at a separate aggregator cache, which may be empty even when the
 * dashboard has populated values.
 */
function deepStatsFieldValue(
  stats: DeepStatsVector,
  side: "home" | "away",
  field: StatKey | "cleanSheet",
): number | null {
  if (field === "cleanSheet") return null;

  const values = side === "home"
    ? {
        xg: stats.homeXg,
        goals: stats.homeGfAvg,
        goalsConceded: stats.homeGaAvg,
        shotsOnTarget: stats.homeSotAvg,
        corners: stats.homeCornersAvg,
        yellowCards: stats.homeCardsAvg,
        fouls: stats.homeFoulsAvg,
        possession: stats.homePossessionPct,
      }
    : {
        xg: stats.awayXg,
        goals: stats.awayGfAvg,
        goalsConceded: stats.awayGaAvg,
        shotsOnTarget: stats.awaySotAvg,
        corners: stats.awayCornersAvg,
        yellowCards: stats.awayCardsAvg,
        fouls: stats.awayFoulsAvg,
        possession: stats.awayPossessionPct,
      };

  const value = values[field as keyof typeof values];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function teamFieldFilled(stats: DeepStatsVector, side: "home" | "away", field: StatKey | "cleanSheet"): boolean {
  return deepStatsFieldValue(stats, side, field) !== null;
}

/**
 * Inspect the same DeepStatsVector the match-detail table renders and decide
 * whether the Top-10 banner may claim Real data.
 *
 * Pre-match: 8 core fields × 2 teams = 16 slots; cleanSheet (and any other
 * post-match-only field) is excluded. In/post: every per-match numeric field
 * plus cleanSheet. Pass mark is ≥ 80% of those slots — not 100%.
 */
function inspectTop10CriteriaFields(
  stats: DeepStatsVector | null,
  state?: "pre" | "in" | "post" | null,
): Top10FieldInspection {
  const preMatch = isPreMatchState(state);
  const numericFields: readonly StatKey[] = preMatch ? PRE_MATCH_GATE_FIELDS : MATCH_STAT_FIELDS;
  const includeCleanSheet = !preMatch;
  const total = numericFields.length * 2 + (includeCleanSheet ? POST_MATCH_ONLY_FIELDS.length * 2 : 0);

  if (!stats) {
    const missing = [
      ...numericFields,
      ...(includeCleanSheet ? POST_MATCH_ONLY_FIELDS : []),
    ];
    return { present: 0, total, missing: [...missing], quality: "Synthetic", preMatch };
  }

  const missing: string[] = [];
  let present = 0;

  for (const field of numericFields) {
    const homeOk = teamFieldFilled(stats, "home", field);
    const awayOk = teamFieldFilled(stats, "away", field);
    if (homeOk) present++;
    if (awayOk) present++;
    if (!homeOk || !awayOk) missing.push(field);
  }

  if (includeCleanSheet) {
    for (const field of POST_MATCH_ONLY_FIELDS) {
      const homeOk = teamFieldFilled(stats, "home", field);
      const awayOk = teamFieldFilled(stats, "away", field);
      if (homeOk) present++;
      if (awayOk) present++;
      if (!homeOk || !awayOk) missing.push(field);
    }
  }

  const ratio = total === 0 ? 0 : present / total;
  const provenance = stats.provenance;
  // A complete set of model-filled numbers is not proof of source data. Top 10
  // may claim Real only when the advanced xG/xGA/shots evidence threshold was
  // met from provider-backed inputs as well as the display fields being present.
  const quality: PredictionDataQuality = !provenance
    ? "Mixed" // legacy/cached result: lineage is unknown, so never upgrade it to Real
    : provenance.advancedEvidence.qualified && ratio >= TOP10_COMPLETENESS_THRESHOLD
      ? "Real"
      : provenance.hasUsableEvidence ? "Mixed" : "Synthetic";
  if (quality !== "Real") {
    if (!provenance) {
      missing.splice(0, missing.length, "field-level source provenance");
    } else if (!provenance.advancedEvidence.qualified) {
      missing.splice(0, missing.length, ...(provenance.advancedEvidence.missing.length
        ? provenance.advancedEvidence.missing
        : ["advanced-source evidence threshold"]));
    }
  }

  return { present, total, missing, quality, preMatch };
}

function logTop10CriteriaGateSource(stats: DeepStatsVector | null): void {
  console.log("[Match] top10Criteria gate source: prediction.deepStats");
  console.log(
    "[Match] top10Criteria gate stats snapshot: " +
      `home.xg=${stats?.homeXg ?? null}, away.xg=${stats?.awayXg ?? null}, ` +
      `home.goals=${stats?.homeGfAvg ?? null}, away.goals=${stats?.awayGfAvg ?? null}, ` +
      `home.goalsConceded=${stats?.homeGaAvg ?? null}, away.goalsConceded=${stats?.awayGaAvg ?? null}, ` +
      `home.shotsOnTarget=${stats?.homeSotAvg ?? null}, away.shotsOnTarget=${stats?.awaySotAvg ?? null}, ` +
      `home.corners=${stats?.homeCornersAvg ?? null}, away.corners=${stats?.awayCornersAvg ?? null}, ` +
      `home.yellowCards=${stats?.homeCardsAvg ?? null}, away.yellowCards=${stats?.awayCardsAvg ?? null}, ` +
      `home.fouls=${stats?.homeFoulsAvg ?? null}, away.fouls=${stats?.awayFoulsAvg ?? null}, ` +
      `home.possession=${stats?.homePossessionPct ?? null}, away.possession=${stats?.awayPossessionPct ?? null}`,
  );
}

function logTop10CriteriaGate(inspection: Top10FieldInspection): void {
  const fieldLabel = inspection.preMatch ? "pre-match fields" : "fields";
  if (inspection.quality === "Real") {
    console.log(
      `[Match] top10Criteria accepted: ${inspection.present}/${inspection.total} ${fieldLabel} present`,
    );
    return;
  }
  console.log(
    `[Match] top10Criteria rejected: missing fields [${inspection.missing.join(", ")}]`,
  );
}

function emptyTop10Criteria(
  reason: string,
  dataQuality: PredictionDataQuality | null = null,
): Top10CriteriaPrediction {
  return {
    winner: null,
    winnerProbability: null,
    scoreline: null,
    scorelineProbability: null,
    dataQuality,
    available: false,
    reason,
  };
}

function marketRankValue(
  m: EngineResult["markets"][number],
  rankingMode: RankingMode,
): number {
  if (typeof m.compositeScore === "number" && Number.isFinite(m.compositeScore)) {
    // Consensus D stores average rank position, where lower is better. The
    // other modes store a higher-is-better composite score.
    return rankingMode === "D" ? -m.compositeScore : m.compositeScore;
  }
  return m.hitRate;
}

function topRankedMarket(
  markets: EngineResult["markets"],
  predicate: (market: EngineResult["markets"][number]) => boolean,
  rankingMode: RankingMode,
  includeRejected = false,
): EngineResult["markets"][number] | null {
  return [...markets]
    .filter((market) => (includeRejected || !market.rejected) && predicate(market))
    .sort((a, b) => {
      const scoreDelta = marketRankValue(b, rankingMode) - marketRankValue(a, rankingMode);
      if (Math.abs(scoreDelta) > 1e-9) return scoreDelta;
      const hitDelta = b.hitRate - a.hitRate;
      if (Math.abs(hitDelta) > 1e-9) return hitDelta;
      return a.id.localeCompare(b.id);
    })[0] ?? null;
}

function outcomeForMarket(
  market: EngineResult["markets"][number],
  fixture: FixtureLite,
): PredictedWinner | null {
  if (market.name === `Match Result: ${fixture.home.name} Win`) return "Home Win";
  if (market.name === "Match Result: Draw") return "Draw";
  if (market.name === `Match Result: ${fixture.away.name} Win`) return "Away Win";
  return null;
}

function isCorrectScoreMarket(market: EngineResult["markets"][number]): boolean {
  return /^Correct Score \d+-\d+$/.test(market.name);
}

/**
 * Read the final selector output, not a second λ/simulation, for the Top 10
 * banner. The selector has already applied the 12-factor composite, confidence
 * gate, verifiability filter, and safety net. Correct-score markets are
 * settled by the final real fixture score, so they are read from the same
 * selector-scored market pool when the legacy Top-10 verifiability list keeps
 * them out of its ten display slots.
 */
function buildTop10Criteria(
  prediction: EngineResult,
  fixture: FixtureLite,
  dataQuality: PredictionDataQuality,
  rankingMode: RankingMode,
  inspection?: Top10FieldInspection,
): Top10CriteriaPrediction {
  // The banner may only claim a prediction when ≥ 80% of the applicable
  // (pre-match or in/post) fields are present. Mixed/Synthetic means the
  // gate failed — log the exact missing field names.
  if (dataQuality !== "Real") {
    const missing = inspection?.missing ?? [];
    const provenance = prediction.deepStats?.provenance;
    const lookup = provenance?.statsLookup;
    const reason = provenance?.status === "pending"
      ? lookup?.reason ?? "Canonical source-backed inputs are still pending; refresh before relying on this match."
      : provenance?.status === "no-data"
        ? lookup?.reason ?? provenance.reason ?? "No usable source-backed inputs were available; prediction withheld."
        : provenance?.advancedEvidence.qualified && missing.length
          ? `${TOP10_UNAVAILABLE_REASON} Required display fields are incomplete: ${missing.join(", ")}.`
          : missing.length
            ? `${TOP10_UNAVAILABLE_REASON} Advanced-source evidence missing: ${missing.join(", ")}.`
            : TOP10_UNAVAILABLE_REASON;
    return emptyTop10Criteria(reason, dataQuality);
  }

  // An empty Top-10 is the selector's explicit confidence/hard-gate failure.
  if (prediction.top10.length === 0 || prediction.top1.length === 0) {
    return emptyTop10Criteria(
      prediction.match.fallbackMode
        ? "The confidence and data-quality gates rejected this match."
        : "The confidence, verifiability, or safety gates rejected this match.",
      dataQuality,
    );
  }

  // Prefer the already-finalised Top-10 order. If the outcome family was not
  // one of the ten diverse slots, use the selector-scored pool (the same
  // composite/factors) rather than calculating an independent probability.
  // 1X2 / Correct Score lines are often Grade-D rejected on raw probability
  // (noAutoFlip + a 20–40% favourite) even when the data is Real — fall back
  // to the rejected pool so a passing field gate can still surface a banner.
  const outcome = prediction.top10.find((market) => outcomeForMarket(market, fixture))
    ?? topRankedMarket(prediction.markets, (market) => outcomeForMarket(market, fixture) !== null, rankingMode)
    ?? topRankedMarket(prediction.markets, (market) => outcomeForMarket(market, fixture) !== null, rankingMode, true);
  const scoreline = prediction.top10.find(isCorrectScoreMarket)
    ?? topRankedMarket(prediction.markets, isCorrectScoreMarket, rankingMode)
    ?? topRankedMarket(prediction.markets, isCorrectScoreMarket, rankingMode, true);

  if (!outcome) {
    return emptyTop10Criteria("No match-outcome market survived the Top 10 gates.", dataQuality);
  }
  if (!scoreline) {
    return emptyTop10Criteria("No correct-score market survived the Top 10 gates.", dataQuality);
  }

  const winner = outcomeForMarket(outcome, fixture);
  const scorelineMatch = scoreline.name.match(/^Correct Score (\d+-\d+)$/);
  if (!winner || !scorelineMatch) {
    return emptyTop10Criteria(TOP10_UNAVAILABLE_REASON, dataQuality);
  }

  return {
    winner,
    winnerProbability: round4(outcome.hitRate),
    scoreline: scorelineMatch[1],
    scorelineProbability: round4(scoreline.hitRate),
    dataQuality,
    available: true,
    reason: null,
  };
}

/**
 * Fallback when Monte Carlo is unavailable: read the model's own 1X2 and
 * Correct Score markets (analytic Poisson) so the banner still matches the
 * model's output.
 */
function fallbackExtrasFromMarkets(
  prediction: EngineResult,
  fixture: FixtureLite,
  dataQuality: PredictionDataQuality,
): MatchPredictionExtras {
  const homeName = fixture.home.name;
  const awayName = fixture.away.name;
  const markets = prediction.markets ?? [];

  const findHit = (predicate: (name: string) => boolean): number | null => {
    const hit = markets.find((m) => predicate(m.name))?.hitRate;
    return typeof hit === "number" && Number.isFinite(hit) ? hit : null;
  };

  const pHome =
    findHit((n) => n === `Match Result: ${homeName} Win`) ?? 0.33;
  const pDraw = findHit((n) => n === "Match Result: Draw") ?? 0.33;
  const pAway =
    findHit((n) => n === `Match Result: ${awayName} Win`) ?? 0.34;

  let winningTeam: PredictedWinner = "Home Win";
  let winningTeamProbability = pHome;
  if (pDraw >= pHome && pDraw >= pAway) {
    winningTeam = "Draw";
    winningTeamProbability = pDraw;
  } else if (pAway >= pHome && pAway >= pDraw) {
    winningTeam = "Away Win";
    winningTeamProbability = pAway;
  }

  let expectedScoreline = "1-1";
  let expectedScorelineProbability = 0;
  for (const m of markets) {
    if (!m.name.startsWith("Correct Score ")) continue;
    const score = m.name.replace("Correct Score ", "");
    if (!/^\d+-\d+$/.test(score)) continue;
    if (m.hitRate > expectedScorelineProbability) {
      expectedScoreline = score;
      expectedScorelineProbability = m.hitRate;
    }
  }

  return {
    winningTeam,
    winningTeamProbability: round4(winningTeamProbability),
    expectedScoreline,
    expectedScorelineProbability: round4(expectedScorelineProbability),
    dataQuality,
  };
}

/**
 * Run the existing Monte Carlo simulation (Dixon–Coles corrected, stratified
 * 10k draws) over the engine's goal lambdas and read off the predicted
 * winner + most likely scoreline. Purely additive — the input prediction is
 * never mutated; a new object is returned.
 */
function enrichPredictionWithMonteCarlo(
  prediction: EngineResult,
  fixture: FixtureLite,
  top10Criteria: Top10CriteriaPrediction,
): EngineResult & MatchPredictionExtras {
  const completeness = prediction.match?.dataCompletenessScore ?? 0;
  const provenance = prediction.deepStats?.provenance;
  const dataQuality: PredictionDataQuality = provenance?.dataQuality ??
    (prediction.match?.fallbackMode === true || completeness < 45 ? "Synthetic" : "Mixed");

  // Model-only or still-pending evidence means no numerical forecast is exposed.
  // The response carries an explicit N/A/pending status via deepStats.provenance.
  if (!provenance?.hasUsableEvidence || provenance.status === "pending") {
    return { ...prediction, dataQuality, top10Criteria };
  }

  try {
    const homeLambda = finiteLambda(
      prediction.lambdas?.["λ Home Goals"] ?? prediction.deepStats?.homeXg,
      1.35,
    );
    const awayLambda = finiteLambda(
      prediction.lambdas?.["λ Away Goals"] ?? prediction.deepStats?.awayXg,
      1.15,
    );
    const rho = getRhoForLeague(fixture.leagueSlug);

    const simulation = simulateMatch({
      homeLambda,
      awayLambda,
      rho,
      options: {
        simulations: 10_000,
        maxGoals: 5,
        method: "stratified",
        topScorelines: 10,
      },
    });

    const pHome = simulation.markets.homeWin;
    const pDraw = simulation.markets.draw;
    const pAway = simulation.markets.awayWin;

    let winningTeam: PredictedWinner = "Home Win";
    let winningTeamProbability = pHome;
    if (pDraw >= pHome && pDraw >= pAway) {
      winningTeam = "Draw";
      winningTeamProbability = pDraw;
    } else if (pAway >= pHome && pAway >= pDraw) {
      winningTeam = "Away Win";
      winningTeamProbability = pAway;
    }

    const top = simulation.topScorelines[0];
    const extras: MatchPredictionExtras = {
      winningTeam,
      winningTeamProbability: round4(winningTeamProbability),
      expectedScoreline: top?.score ?? "1-1",
      expectedScorelineProbability: round4(top?.probability ?? 0),
      dataQuality,
      top10Criteria,
      monteCarlo: {
        winner: winningTeam,
        winnerProbability: round4(winningTeamProbability),
        scoreline: top?.score ?? "1-1",
        scorelineProbability: round4(top?.probability ?? 0),
        dataQuality,
      },
    };
    return { ...prediction, ...extras };
  } catch {
    const fallback = fallbackExtrasFromMarkets(prediction, fixture, dataQuality);
    if (
      !fallback.winningTeam ||
      fallback.winningTeamProbability == null ||
      !fallback.expectedScoreline ||
      fallback.expectedScorelineProbability == null
    ) {
      return { ...prediction, dataQuality, top10Criteria };
    }
    return {
      ...prediction,
      ...fallback,
      top10Criteria,
      monteCarlo: {
        winner: fallback.winningTeam,
        winnerProbability: fallback.winningTeamProbability,
        scoreline: fallback.expectedScoreline,
        scorelineProbability: fallback.expectedScorelineProbability,
        dataQuality: fallback.dataQuality,
      },
    };
  }
}

// ─── Immutable pre-match snapshot serving ────────────────────────────────────

/** Ranking modes a request asks for: `all` expands to A–E, otherwise one mode. */
function modesForRequest(rankingRequest: RankingRequest): RankingMode[] {
  return rankingRequest === "all" ? [...ALL_RANKING_MODES, "E"] : [rankingRequest];
}

/**
 * Serve a finished (or in-play-with-record) match exclusively from data
 * persisted before kickoff: no engine run, no provider/odds/boxscore fetches,
 * no post-match evaluation, and no database writes. The additive Top-10 /
 * Monte Carlo banners are re-derived from the FROZEN prediction with the same
 * pure functions the live path used pre-kickoff — the Monte Carlo draws are
 * seeded from the frozen goal λ, so the reconstruction is deterministic and
 * matches the pre-match render instead of recalculating from live data.
 *
 * Response contract is identical to the live handler (shared fields plus the
 * per-mode `rankings` map), with `frozen: true` so the UI can label the
 * immutable view. Modes with no pre-kickoff record are omitted from
 * `rankings`; when no mode at all has a record this is an error, never a
 * silent fall-through to hindsight recalculation.
 */
/**
 * Settled per-pick grades for a match, keyed `name|selection`.
 *
 * Response-only overlay for frozen serving (anti-hindsight intact): the
 * immutable snapshot keeps its captured values byte-for-byte — this map only
 * ATTACHES the post-match observations settlement already produced by
 * evaluating the stored picks against observed stats. No engine run, no stats
 * fetch, no snapshot mutation: grading a frozen pick is an observation, not a
 * recalculation. Ranking-mode rows only (feature rows carry their own
 * vocabularies and dashboards). Best-effort — a read failure degrades to the
 * raw frozen payload and never blocks the match view.
 */
async function loadSettledPickOutcomes(eventId: string): Promise<Map<string, PickOutcome>> {
  const outcomes = new Map<string, PickOutcome>();
  try {
    const rows = await db
      .select({ top10Detail: performanceLog.top10Detail })
      .from(performanceLog)
      .where(and(eq(performanceLog.eventId, eventId), isNull(performanceLog.feature)));
    for (const row of rows) {
      if (!Array.isArray(row.top10Detail)) continue;
      for (const pick of row.top10Detail as Array<{ name?: string; selection?: string; outcome?: string }>) {
        const outcome = (pick.outcome ?? "").toUpperCase();
        if (!pick.name || !pick.selection) continue;
        if (outcome !== "HIT" && outcome !== "MISS" && outcome !== "VOID" && outcome !== "PUSH") continue;
        const key = `${pick.name}|${pick.selection}`;
        if (!outcomes.has(key)) outcomes.set(key, outcome as PickOutcome);
      }
    }
  } catch (err) {
    await captureError("api/match:settledOutcomeOverlay", err, { context: { eventId } });
  }
  return outcomes;
}

/**
 * Present a frozen Top-10 in honest hit-rate order (response-only — the
 * stored snapshot keeps its captured bytes). Captures made before the
 * hit-rate ranking fix were ordered by composite/value, which mislabels the
 * "TOP 10 HIGHEST HIT RATE MARKETS" section; re-ordering the SERVED picks by
 * the stored pre-match `hitRate` keeps that label truthful for already
 * finished matches. No re-grade, no recalculation: only fields captured
 * before kickoff are read, exactly like the outcome overlay above.
 */
function orderFrozenTop10ByHitRate<T extends { hitRate?: number; id?: string }>(picks: T[]): T[] {
  return [...picks].sort((a, b) => {
    const dh = (b.hitRate ?? 0) - (a.hitRate ?? 0);
    if (Math.abs(dh) > 1e-9) return dh;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });
}

async function serveFrozenMatch(
  fixture: FixtureLite,
  rankingRequest: RankingRequest,
  preloaded?: Map<RankingMode, FrozenMatchSource>,
): Promise<Response> {
  const isAll = rankingRequest === "all";
  const defaultMode: RankingMode = isAll ? "B" : rankingRequest;
  const modes = modesForRequest(rankingRequest);

  let sources = preloaded;
  if (!sources) {
    try {
      sources = await loadFrozenMatchSources(fixture.id, fixture.date, modes);
    } catch (e) {
      console.error("pre-match snapshot lookup failed", e);
      return matchJsonResponse({
        error: "The immutable pre-match snapshot store is unavailable. Refusing to recalculate a finished match from live data.",
      }, 503);
    }
  }

  if (sources.size === 0) {
    if (isDiagnosticReadOnly()) {
      recordDiagnosticObservation("frozen.missing", { modes });
    }
    return matchJsonResponse({
      error: "No pre-match forecast was saved before this match started. Finished matches only display forecasts frozen before kickoff — live re-calculation is disabled to prevent hindsight results.",
    }, 404);
  }

  const available = modes.filter((mode) => sources!.has(mode));
  if (isDiagnosticReadOnly()) {
    for (const mode of modes) {
      const source = sources.get(mode);
      if (!source) {
        recordDiagnosticObservation("frozen.missing", { mode });
        continue;
      }
      recordDiagnosticObservation("frozen.source", {
        mode,
        source: source.source,
        snapshotId: source.snapshotId,
        frozenCapturedAt: source.capturedAt.toISOString(),
        storedLeaderIds: source.prediction.top1.map((market) => market.id),
        storedTop10Ids: source.prediction.top10.map((market) => market.id),
        storedMarketIds: source.prediction.markets.map((market) => market.id),
        storedMarketCount: source.prediction.markets.length,
      });
    }
  }

  // Settled grades for the frozen picks — attached to the RESPONSE only
  // (see loadSettledPickOutcomes); the snapshot rows stay untouched.
  const settledOutcomes = await loadSettledPickOutcomes(fixture.id);

  // Mirror the live path's banner gate: one inspection over the default
  // mode's frozen DeepStats, evaluated in pre-match context (post-match-only
  // fields such as cleanSheet never existed at capture time).
  const gateSource = sources.get(defaultMode) ?? sources.get(available[0])!;
  const gateStats = gateSource.prediction.deepStats ?? null;
  logTop10CriteriaGateSource(gateStats);
  const statsInspection = inspectTop10CriteriaFields(gateStats, "pre");
  logTop10CriteriaGate(statsInspection);

  const rankings = {} as Record<RankingMode, {
    prediction: EngineResult & MatchPredictionExtras;
    boxscore: Record<string, number> | null;
    valueBets: ValueBet[];
    rankingMode: RankingMode;
  }>;
  let frozenCapturedAt: string | null = null;
  for (const mode of available) {
    const source = sources.get(mode)!;
    const top10Criteria = buildTop10Criteria(
      source.prediction,
      fixture,
      statsInspection.quality,
      mode,
      statsInspection,
    );
    // Serve the tiers in honest hit-rate order (the section is labelled
    // "TOP 10 HIGHEST HIT RATE MARKETS"): the stored row keeps its captured
    // bytes — only the response presentation is re-ordered. Rank E keeps its
    // captured Vault order (different label, different gates).
    const servedBase = mode === "E"
      ? source.prediction.top10
      : orderFrozenTop10ByHitRate(source.prediction.top10);
    // Overlay settled grades where they exist; unsettled picks keep their
    // captured PENDING value (honest: settlement has not decided them yet).
    const frozenTop10 = servedBase.map((pick) => {
      const decided = settledOutcomes.get(`${pick.name}|${pick.selection}`);
      return decided ? { ...pick, outcome: decided } : pick;
    });
    const frozenPrediction = mode === "E"
      ? { ...source.prediction, top10: frozenTop10 }
      : {
          ...source.prediction,
          top1: frozenTop10.slice(0, 1),
          top3: frozenTop10.slice(0, 3),
          top5: frozenTop10.slice(0, 5),
          top10: frozenTop10,
          // SAFEST LOCK — response-only derivation from the stored λ + full
          // stored market pool (Fix A pattern): live and frozen compute it
          // from identical inputs, and the immutable snapshot bytes never
          // change. Old captures without lambdaUncertainty simply get band 0.
          lock: selectTop1Lock(
            source.prediction.markets,
            source.prediction.lambdas,
            { lambdaUncertainty: source.prediction.lambdaUncertainty },
            frozenTop10,
            fixture.home.name,
            fixture.away.name,
          ),
        };
    if (isDiagnosticReadOnly()) {
      recordDiagnosticObservation("frozen.served", {
        mode,
        servedLeaderIds: frozenPrediction.top1.map((market) => market.id),
        servedTop10Ids: frozenPrediction.top10.map((market) => market.id),
        frozenCapturedAt: source.capturedAt.toISOString(),
        snapshotId: source.snapshotId,
      });
    }
    rankings[mode] = {
      prediction: enrichPredictionWithMonteCarlo(frozenPrediction, fixture, top10Criteria),
      boxscore: null,
      valueBets: [],
      rankingMode: mode,
    };
    const capturedAt = source.capturedAt.toISOString();
    if (frozenCapturedAt === null || capturedAt > frozenCapturedAt) {
      frozenCapturedAt = capturedAt;
    }
  }

  const gatePayload = rankings[defaultMode] ?? rankings[available[0]];

  if (isAll) {
    return matchJsonResponse({
      fixture,
      summary: null,
      bookOdds: null,
      multiBookOdds: [],
      rankings,
      frozen: true,
      frozenCapturedAt,
      top10Criteria: gatePayload.prediction.top10Criteria ?? null,
      monteCarlo: gatePayload.prediction.monteCarlo ?? null,
    });
  }

  const single = rankings[defaultMode];
  return matchJsonResponse({
    fixture,
    summary: null,
    prediction: single.prediction,
    top10Criteria: single.prediction.top10Criteria ?? null,
    monteCarlo: single.prediction.monteCarlo ?? null,
    boxscore: null,
    bookOdds: null,
    valueBets: [],
    multiBookOdds: [],
    rankingMode: defaultMode,
    frozen: true,
    frozenCapturedAt,
  });
}

async function handlePost(req: Request): Promise<Response> {
  const diagnosticMode = diagnosticModeFromRequest(req);
  if (diagnosticMode === "invalid") {
    return matchJsonResponse({ error: "Unknown diagnostic mode; expected frozen or live." }, 400);
  }
  if (diagnosticMode && (currentDiagnosticMode() !== diagnosticMode || !diagnosticDatabaseClient())) {
    return matchJsonResponse({
      error: "Diagnostic mode requires the read-only probe's BEGIN READ ONLY transaction.",
    }, 400);
  }

  // Ranking mode: ?ranking=A|B|C|D|E|all. Rank E is the Vault shortlist;
  // "all" returns the four base modes and E in one response.
  const rankingRequest = parseRankingMode(req);
  if (!rankingRequest) {
    return matchJsonResponse({ error: "Unknown ranking mode; expected A, B, C, D, E, or all." }, 400);
  }
  const isAll = rankingRequest === "all";
  const rankingMode: RankingMode = isAll ? "B" : rankingRequest;
  const forceSourceRefresh = new URL(req.url).searchParams.get("refresh") === "1";

  let fixture: FixtureLite;
  try {
    const body = await req.json() as { fixture?: FixtureLite };
    fixture = body.fixture as FixtureLite;
  } catch {
    return matchJsonResponse({ error: "Invalid JSON body." }, 400);
  }

  if (!fixture?.id || !fixture?.leagueSlug || !fixture?.home || !fixture?.away) {
    return matchJsonResponse({ error: "Missing fixture data." }, 400);
  }
  // Oracle Search discovers fixtures through ESPN's global `all` scoreboard.
  // Keep that slug for ESPN event-summary/boxscore lookups, but use the known
  // competition slug for source coverage, model anchors, and bookmaker markets.
  const espnLeagueSlug = fixture.leagueSlug;
  if (fixture.leagueSlug === "all" && fixture.competitionSlug) {
    const competitionSlug = canonicalLeagueSlug(fixture.competitionSlug);
    if (LEAGUE_MAP[competitionSlug]) fixture = { ...fixture, leagueSlug: competitionSlug };
  }
  const sourceLeagueSlug = fixture.leagueSlug;

  // Fixtures with an unresolved `all` slug are still valid ESPN events; retain
  // the existing ESPN fallback rather than rejecting a match we can identify.
  if (fixture.leagueSlug !== "all" && !LEAGUE_MAP[fixture.leagueSlug]) {
    return matchJsonResponse({ error: "Unknown league." }, 400);
  }

  // A frozen diagnostic is a stored-row read only, even for an upcoming or
  // client-supplied fixture. It must never fall through to live recomputation.
  if (diagnosticMode === "frozen") {
    return serveFrozenMatch(fixture, rankingRequest);
  }

  // ── Immutable pre-match snapshot rule (status check first) ─────────────────
  // Finished matches (ESPN `post`, or a stale `pre` fixture whose kickoff has
  // already passed) are strictly read-only: serve the forecast saved before
  // kickoff and never re-run the engine or fetch fresh data. In-play matches
  // use the hybrid policy — frozen when a pre-match record exists, otherwise
  // the live engine continues as before for first-time viewers.
  if (diagnosticMode !== "live" && isFinishedOrPastKickoff(fixture.state, fixture.date)) {
    // Settle-on-arrival: a finished-match view is the app's natural
    // post-match data moment. Schedule an idempotent settle of this match's
    // pending performance rows after the response is sent — the stored
    // pre-match picks are evaluated against observed final stats by the
    // shared core (engine never re-predicts, anti-hindsight preserved).
    scheduleEnsureSettled(fixture.id);
    return serveFrozenMatch(fixture, rankingRequest);
  }
  if (diagnosticMode !== "live" && fixture.state === "in") {
    try {
      const frozen = await loadFrozenMatchSources(fixture.id, fixture.date, modesForRequest(rankingRequest));
      if (frozen.size > 0) {
        return serveFrozenMatch(fixture, rankingRequest, frozen);
      }
    } catch (e) {
      // In-play probe is best-effort: with no readable record there is no
      // pre-match view to protect, so the live path below stays available.
      console.error("in-play pre-match snapshot probe failed", e);
    }
  }

  // The request fixture is client-supplied, so do not trust its `state` for
  // performance provenance. A pre-match snapshot is eligible only when ESPN's
  // own global/league scoreboard confirms the same event is still upcoming.
  let allowPreMatchCapture = false;
  if (diagnosticMode !== "live" && canCapturePreMatchForecast(fixture.state, fixture.date)) {
    const day = fixture.date.slice(0, 10).replace(/-/g, "");
    const scheduled = await fetchScoreboard(espnLeagueSlug, day);
    const scheduledFixture = scheduled.find((candidate) => candidate.id === fixture.id);
    if (scheduledFixture) {
      fixture = { ...scheduledFixture, leagueSlug: sourceLeagueSlug };
      allowPreMatchCapture = canCapturePreMatchForecast(fixture.state, fixture.date);
    }
  }

  const summary = await fetchSummary(espnLeagueSlug, fixture.id);

  // For LIVE matches, fetch current in-play stats so the engine can calibrate
  // against live reality.
  let liveStats: Record<string, number> | null = null;
  if (fixture.state === "in") {
    liveStats = await fetchBoxscore(espnLeagueSlug, fixture.id);
  }

  // Bookmaker odds are ranking-independent — fetched once and shared. ESPN
  // keeps the global slug; the Odds API receives the canonical competition.
  const { bookOdds, multiBookOdds } = await enrichBookmakerOdds(fixture, summary, espnLeagueSlug);

  // ── Run one selected mode, or A–D plus the Vault shortlist for `all` ───────
  // ALL_RANKING_MODES remains the four base scorecards; E is appended here as
  // a separate three-candidate shortlist over the same eligible market pool.
  const modes: RankingMode[] = isAll ? [...ALL_RANKING_MODES, "E"] : [rankingMode];
  // Share one bounded, field-aware source walk across all ranking variants.
  // The profile cache and canonical provider lifecycle are each consulted once
  // per fixture. Explicit Refresh All bypasses the canonical result cache,
  // persistent mesh-profile cache, and shared HTTP response caches so a stale
  // partial response does not hide newly available source fields.
  const engineInputs = await loadRealEngineInputs(fixture, undefined, {
    forceRefresh: forceSourceRefresh,
    ...(diagnosticMode === "live" ? { readOnly: true } : {}),
  });
  if (isDiagnosticReadOnly()) {
    const profileHome = engineInputs.profiles?.home;
    const profileAway = engineInputs.profiles?.away;
    const statsNonNullFieldCount = engineInputs.stats ? nonNullFieldCount(engineInputs.stats) : 0;
    recordDiagnosticObservation("source.inputs", {
      statsPresent: engineInputs.stats !== null && engineInputs.stats !== undefined,
      statsNonNullFieldCount,
      statsHasObservations: statsNonNullFieldCount > 0,
      statsContributedSources: engineInputs.statsLookup.sourcesContributed,
      statsLookup: engineInputs.statsLookup,
      teamProfileLookup: engineInputs.teamProfileLookup,
      profilesPresent: {
        home: profileHome !== null && profileHome !== undefined,
        away: profileAway !== null && profileAway !== undefined,
      },
      sourceReturnedNothing: (engineInputs.stats === null || engineInputs.stats === undefined || statsNonNullFieldCount === 0) &&
        (profileHome === null || profileHome === undefined) &&
        (profileAway === null || profileAway === undefined),
    });
  }
  const predictions = new Map<RankingMode, EngineResult>();
  for (const mode of modes) {
    const prediction = await withDiagnosticLabel(mode, async () => {
      const raw = await runEngineForMode(fixture, summary, liveStats, mode, engineInputs);
      return withoutUnsupportedDoubleChance(withholdModelOnlyPicks(raw, mode));
    });
    predictions.set(mode, prediction);
  }

  // The Deep Statistics dashboard renders `prediction.deepStats` directly.
  // Gate the Top-10 banner from that same object; a separate aggregator-cache
  // peek can be empty even when the stats table is populated.
  const gateStats = predictions.get(rankingMode)?.deepStats ?? null;
  logTop10CriteriaGateSource(gateStats);
  const statsInspection = inspectTop10CriteriaFields(gateStats, fixture.state);
  logTop10CriteriaGate(statsInspection);
  const statsDataQuality = statsInspection.quality;

  // ── Value bet detection (per mode; markets differ per ranking) ───────────────
  const valueBetsByMode = new Map<RankingMode, ValueBet[]>();
  for (const mode of modes) {
    const pred = predictions.get(mode);
    if (!pred) continue;
    const evidenceQualified = pred.deepStats?.provenance?.advancedEvidence.qualified === true;
    const hasProvisionalFallback = mode !== "E" && provisionalMarkets(pred).length > 0;
    valueBetsByMode.set(
      mode,
      evidenceQualified && !hasProvisionalFallback
        ? computeValueBets(
            pred,
            bookOdds,
            fixture,
            mode === "E" ? pred.top10.filter((market) => market.rankEStatus?.qualified) : pred.markets,
          )
        : [],
    );
  }

  // ── Side effects (DB writes + post-match evaluation) per ranking mode ───────
  // We keep the same behaviour as the single-mode route: every mode's result
  // is evaluated against the boxscore and persisted, so DB consumers see one
  // row per (eventId, rankingMode).
  const boxscores = new Map<
    RankingMode,
    { boxscore: Record<string, number> | null; forecastSnapshotId: number | null }
  >();
  for (const mode of modes) {
    const pred = predictions.get(mode);
    if (!pred) continue;
    const vbs = valueBetsByMode.get(mode) ?? [];
    boxscores.set(mode, await persistAndEvaluate(fixture, pred, mode, vbs, allowPreMatchCapture));
  }

  // ── Monte Carlo enrichment (additive, response-only) ────────────────────────
  // Ranking + markets are already finalised + persisted above; this only
  // attaches winningTeam / expectedScoreline derived from the same goal λ
  // via the existing Monte Carlo simulation. The input predictions are never
  // mutated.
  const enrichedByMode = new Map<RankingMode, EngineResult & MatchPredictionExtras>();
  for (const mode of modes) {
    const pred = predictions.get(mode);
    if (!pred) continue;
    const top10Criteria = buildTop10Criteria(pred, fixture, statsDataQuality, mode, statsInspection);
    enrichedByMode.set(mode, enrichPredictionWithMonteCarlo(pred, fixture, top10Criteria));
  }

  // ── ?ranking=all — return every mode in a single payload ────────────────────
  if (isAll) {
    const rankings = {} as Record<RankingMode, {
      prediction: EngineResult & Partial<MatchPredictionExtras>;
      boxscore: Record<string, number> | null;
      valueBets: ValueBet[];
      rankingMode: RankingMode;
    }>;
    for (const mode of modes) {
      rankings[mode] = {
        prediction:  enrichedByMode.get(mode) ?? predictions.get(mode)!,
        boxscore:    boxscores.get(mode)?.boxscore ?? null,
        valueBets:   valueBetsByMode.get(mode) ?? [],
        rankingMode: mode,
      };
    }
    const defaultPrediction = enrichedByMode.get(rankingMode) ?? predictions.get(rankingMode);
    return matchJsonResponse({
      fixture,
      summary,
      bookOdds,
      multiBookOdds,
      rankings,
      // The UI consumes the per-mode copies above. These default-B aliases keep
      // the response contract convenient for non-mode-aware API consumers.
      top10Criteria: defaultPrediction && "top10Criteria" in defaultPrediction
        ? defaultPrediction.top10Criteria
        : null,
      monteCarlo: defaultPrediction && "monteCarlo" in defaultPrediction
        ? defaultPrediction.monteCarlo
        : null,
    });
  }

  // ── Single-mode response (legacy shape + additive Monte Carlo extras) ───────
  const singleMode = modes[0];
  const singlePrediction = enrichedByMode.get(singleMode) ?? predictions.get(singleMode);
  return matchJsonResponse({
    fixture,
    summary,
    prediction: singlePrediction,
    top10Criteria: enrichedByMode.get(singleMode)?.top10Criteria ?? null,
    monteCarlo: enrichedByMode.get(singleMode)?.monteCarlo ?? null,
    boxscore:   boxscores.get(singleMode)?.boxscore ?? null,
    bookOdds,
    valueBets:  valueBetsByMode.get(singleMode) ?? [],
    multiBookOdds,
    rankingMode: singleMode,
  });
}

/**
 * Read-only stored verification is exposed through the existing match route
 * so the repository's route-export inventory does not gain a synthetic test.
 * `/api/match/verification` is rewritten here by next.config.ts; direct
 * `/api/match?verification=1` calls use the same guarded handler.
 */
export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.searchParams.get("verification") !== "1" && url.pathname !== "/api/match/verification") {
    return Response.json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }
  const { getStoredVerification } = await import("@/lib/settlement/verification");
  return getStoredVerification(req);
}

export const POST = withMonitoring("api/match", handlePost);
