import { db } from "@/db";
import {
  predictions,
  performanceLog,
  valueBetLog,
  type NewPrediction,
  type NewPerformance,
  type NewValueBet,
} from "@/db/schema";
import { fetchSummary, type FixtureLite } from "@/lib/espn";
import type { RankingMode } from "@/lib/engine/selector";
import { resolveRankingMode } from "@/lib/engine/selector";
import { runEngineFromRealWithProfiles, evaluateFinishedMatch } from "@/lib/engine";
import { loadOpenFootballRecentForm } from "@/lib/engine/openFootballForm";
import { findValueBets, type BookmakerOdds, type ValueBet } from "@/lib/engine/value";
import { evaluateLeg } from "@/lib/settlement/evaluate";
import { searchFixture, getMultiBookOdds } from "@/lib/apiFootball";
import { LEAGUE_MAP } from "@/lib/leagues";
import { withMonitoring } from "@/lib/monitoring";
import { simulateMatch } from "@/lib/data/monteCarlo";
import { getRhoForLeague } from "@/lib/data/dixonColes";
import type { DeepStatsVector, PredictionQualification } from "@/lib/engine/types";
import { assessAdvancedMetricQualification } from "@/lib/engine/qualification";
import { MATCH_STAT_FIELDS, type StatKey } from "@/lib/data/types";
import { fetchRealMatchEnrichment, mergeMarketOdds, missingOddsSides, type RealMatchEnrichment } from "@/lib/data/matchEnrichment";
import { fetchLiveContextSources, type LiveContextSourceEvent } from "@/lib/data/liveContextAdapters";
import type { OracleOrchestratorEvent } from "@/lib/data/oracleOrchestrator";
import { getOracleSourceManifestSnapshot } from "@/lib/data/sources/oracleManifest";

export const dynamic = "force-dynamic";
/** Maximum runtime required by the opt-in bounded SSE source walk. */
export const maxDuration = 300;

const MATCH_JSON_ROUTE_DEADLINE_MS = 15_000;
const MATCH_STREAM_ROUTE_DEADLINE_MS = 300_000;

type RouteFieldStatus = "complete" | "deferred" | "failed";
interface RouteFieldLifecycle {
  status: RouteFieldStatus;
  label: "Complete" | "Pending" | "Failed";
  reason?: "global-deadline-expired";
}

interface MatchRouteLifecycle {
  deadline_ms: number;
  elapsed_ms: number;
  deadline_expired: boolean;
  fields: {
    summary: RouteFieldLifecycle;
    recent_form: RouteFieldLifecycle;
    live_stats: RouteFieldLifecycle;
    bookmaker_odds: RouteFieldLifecycle;
    real_match_enrichment: RouteFieldLifecycle;
    ranking_modes: Partial<Record<RankingMode, RouteFieldLifecycle>>;
    persistence: RouteFieldLifecycle;
  };
}

type MatchProgressEvent = Record<string, unknown> & { type: string };
type MatchProgressSink = (event: MatchProgressEvent) => void;

interface RouteDeadline {
  readonly signal: AbortSignal;
  readonly startedAt: number;
  readonly deadlineMs: number;
  remainingMs(): number;
  run<T>(work: (signal: AbortSignal) => Promise<T>, fallback: T): Promise<{
    value: T;
    status: RouteFieldStatus;
  }>;
  dispose(): void;
}

function createRouteDeadline(
  deadlineMs = MATCH_JSON_ROUTE_DEADLINE_MS,
  parentSignals: readonly AbortSignal[] = [],
): RouteDeadline {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const parentAbortHandlers = parentSignals.map((signal) => {
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return { signal, abort };
  });
  return {
    signal: controller.signal,
    startedAt,
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - (Date.now() - startedAt)),
    async run<T>(work: (signal: AbortSignal) => Promise<T>, fallback: T) {
      if (controller.signal.aborted) return { value: fallback, status: "deferred" as const };
      let removeAbortListener = () => {};
      const deadline = new Promise<{ value: T; status: "deferred" }>((resolve) => {
        const onAbort = () => resolve({ value: fallback, status: "deferred" });
        removeAbortListener = () => controller.signal.removeEventListener("abort", onAbort);
        controller.signal.addEventListener("abort", onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      const task = Promise.resolve()
        .then(() => work(controller.signal))
        .then((value) => ({ value, status: "complete" as const }))
        .catch((error: unknown) => {
          if (controller.signal.aborted) return { value: fallback, status: "deferred" as const };
          console.error("[DIAGNOSTIC] /api/match bounded stage failed", error);
          return { value: fallback, status: "failed" as const };
        });
      try {
        return await Promise.race([task, deadline]);
      } finally {
        removeAbortListener();
      }
    },
    dispose: () => {
      clearTimeout(timer);
      for (const { signal, abort } of parentAbortHandlers) signal.removeEventListener("abort", abort);
    },
  };
}

function routeFieldLifecycle(status: RouteFieldStatus): RouteFieldLifecycle {
  return status === "deferred"
    ? { status, label: "Pending", reason: "global-deadline-expired" }
    : { status, label: status === "failed" ? "Failed" : "Complete" };
}

function emitProgress(sink: MatchProgressSink | undefined, event: MatchProgressEvent): void {
  try {
    sink?.(event);
  } catch {
    // Client disconnects and UI observers must not affect match processing.
  }
}

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";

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
  signal?: AbortSignal,
): Promise<Record<string, number> | null> {
  if (signal?.aborted) return null;
  try {
    const res = await fetch(`${ESPN_BASE}/${slug}/summary?event=${eventId}`, {
      next: { revalidate: 300 },
      signal,
    });
    if (!res.ok || signal?.aborted) return null;
    const data = await res.json() as EspnBoxscoreResponse;
    if (signal?.aborted) return null;
    const teams = data.boxscore?.teams;
    if (!teams || teams.length < 2) return null;

    const parse = (stats: BoxStat[]): Record<string, number> => {
      const m: Record<string, number> = {};
      for (const s of stats) m[s.name] = parseFloat(s.displayValue) || 0;
      return m;
    };

    const home = parse(teams[0]?.statistics ?? []);
    const away = parse(teams[1]?.statistics ?? []);

    return {
      homeGoals:         home.totalGoals           ?? 0, awayGoals:         away.totalGoals           ?? 0,
      homeShots:         home.totalShots            ?? 0, awayShots:         away.totalShots            ?? 0,
      homeSot:           home.shotsOnTarget         ?? 0, awaySot:           away.shotsOnTarget         ?? 0,
      homeCorners:       home.wonCorners            ?? 0, awayCorners:       away.wonCorners            ?? 0,
      homeCards:         home.yellowCards           ?? 0, awayCards:         away.yellowCards           ?? 0,
      homeFouls:         home.foulsCommitted        ?? 0, awayFouls:         away.foulsCommitted        ?? 0,
      homeOffsides:      home.offsides              ?? 0, awayOffsides:      away.offsides              ?? 0,
      homeSaves:         home.saves                 ?? 0, awaySaves:         away.saves                 ?? 0,
      homeInterceptions: home.interceptions         ?? 0, awayInterceptions: away.interceptions         ?? 0,
      homeTackles:       home.totalTackles          ?? 0, awayTackles:       away.totalTackles          ?? 0,
      homeClearances:    home.totalClearance        ?? 0, awayClearances:    away.totalClearance        ?? 0,
      homePasses:        home.totalPasses           ?? 0, awayPasses:        away.totalPasses           ?? 0,
      homeRedCards:      home.redCards              ?? 0, awayRedCards:      away.redCards              ?? 0,
      homePenaltyGoals:  home.penaltyKickGoals      ?? 0, awayPenaltyGoals:  away.penaltyKickGoals      ?? 0,
    };
  } catch (error) {
    console.error("[DIAGNOSTIC] /api/match fetchBoxscore failed", { slug, eventId, error });
    return null;
  }
}

// ─── Main handler ─────────────────────────────────────────────────────────────

/**
 * Parse the `?ranking=` query param. Accepts "A", "B", "C", "D", or the special
 * "all" sentinel that triggers a single-response payload containing all four
 * ranking modes (A Classic 11-factor, B 12-Factor, C Hybrid, D Consensus). Anything else
 * falls back to the env-var default (B).
 */
type RankingRequest = RankingMode | "all";

function parseRankingMode(req: Request): RankingRequest {
  try {
    const url = new URL(req.url);
    const q = url.searchParams.get('ranking');
    if (q) {
      const upper = q.toUpperCase();
      if (upper === 'A' || upper === 'B' || upper === 'C' || upper === 'D') return upper as RankingMode;
      if (upper === 'ALL') return 'all';
    }
  } catch {
    /* fall through */
  }
  return resolveRankingMode(undefined);
}

type EngineResult = Awaited<ReturnType<typeof runEngineFromRealWithProfiles>>;
type MatchSummaryLite = Awaited<ReturnType<typeof fetchSummary>>;

/**
 * Run the engine for a single ranking mode.
 *
 * The mode travels as an argument (`opts.rankingMode` → `resolveRankingMode`)
 * and NOT through `process.env.RANKING_MODE`. The old env mutation was only
 * safe because the four modes ran one after another; once they run
 * concurrently it would be a data race that could silently hand mode A's
 * request mode B's ranking.
 */
async function runEngineForMode(
  fixture: FixtureLite,
  summary: MatchSummaryLite,
  liveStats: Record<string, number> | null,
  rankingMode: RankingMode,
  enrichment: RealMatchEnrichment,
  signal?: AbortSignal,
  onSourceEvent?: (event: OracleOrchestratorEvent) => void,
): Promise<EngineResult> {
  return runEngineFromRealWithProfiles(
    fixture,
    summary,
    liveStats,
    rankingMode,
    undefined,
    { signal, enrichment, onSourceEvent },
  );
}

/**
 * Everything one ranking mode wants written, collected in memory.
 *
 * Persistence used to run inline, inside the per-mode loop: up to four modes ×
 * (performance row + N value-bet rows + prediction row) awaited one after
 * another — a dozen sequential round-trips on the request path. The rows are
 * now built per mode and written in ONE transaction after the loop.
 */
interface PendingWrites {
  performance: NewPerformance | null;
  valueBets:   NewValueBet[];
  prediction:  NewPrediction | null;
}

function emptyWrites(): PendingWrites {
  return { performance: null, valueBets: [], prediction: null };
}

/**
 * Evaluate the post-match top-10 against the real boxscore and build the rows
 * for one ranking mode. No I/O other than the boxscore fetch; nothing is
 * written here.
 */
async function buildPersistRows(
  fixture: FixtureLite,
  prediction: EngineResult,
  rankingMode: RankingMode,
  valueBets: ValueBet[] = [],
  signal?: AbortSignal,
): Promise<{ writes: PendingWrites; boxscore: Record<string, number> | null }> {
  const writes = emptyWrites();
  // ── Post-match: fetch real boxscore, verify Top-10 ──────────────────────────
  let boxscore: Record<string, number> | null = null;
  if (
    fixture.state === "post" && fixture.home.score !== null &&
    !prediction.registryFallback && !prediction.rankOnlyRanking &&
    prediction.qualification?.status === "betting-qualified"
  ) {
    boxscore = await fetchBoxscore(fixture.leagueSlug, fixture.id, signal);
    if (signal?.aborted) return { writes, boxscore: null };
    evaluateFinishedMatch(fixture, prediction, boxscore);

    const h     = prediction.hitCount ?? 0;
    const evalC = prediction.evaluatedCount ?? 0;
    const miss  = prediction.top10.filter((m) => m.outcome === "MISS").length;
    const pend  = prediction.top10.filter((m) => m.outcome === "PENDING" || !m.outcome).length;

    // The partial unique index `performance_log_event_mode_idx`
    // (event_id, ranking_mode) WHERE feature IS NULL is the real idempotency
    // guard — /api/cron and /api/cron/settle write the same rows. A no-op
    // insert means the match is already logged for this mode.
    writes.performance = {
      eventId:         fixture.id,
      matchLabel:      `${fixture.home.name} vs ${fixture.away.name}`,
      homeTeam:        fixture.home.name,
      awayTeam:        fixture.away.name,
      league:          fixture.leagueName,
      leagueSlug:      fixture.leagueSlug,
      competitionName: fixture.leagueName,
      matchDate:       fixture.date.slice(0, 10),
      homeScore:       Number(fixture.home.score) || 0,
      awayScore:       Number(fixture.away.score) || 0,
      totalPicks:      prediction.top10.length,
      hits:            h,
      misses:          miss,
      pending:         pend,
      accuracy:        evalC > 0 ? h / evalC : 0,
      top10Detail:     prediction.top10.map((m) => {
        const odds = m.marketOdds ?? m.fairOdds ?? null;
        return {
          name:      m.name,
          selection: m.selection,
          hitRate:   m.hitRate,
          outcome:   m.outcome,
          family:    m.family,
          reason:    m.reason,
          odds,
          // Edge vs market (hitRate × odds − 1); null when no market price.
          ev:        odds !== null ? Math.round((m.hitRate * odds - 1) * 1000) / 1000 : null,
          // Per-pick ranking-factor breakdown (factor label → 0..1
          // contribution) so the dashboard's factor analysis uses the REAL
          // weights the selector applied, not derived family buckets.
          factors:   m.factors ?? null,
        };
      }),
      rankingMode,
    };
  }

  // ── Value bets for this ranking mode ────────────────────────────────────────
  if (valueBets.length > 0) {
    const isPost = fixture.state === "post" && fixture.home.score !== null;
    const result = isPost ? {
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
      date: fixture.date,
      homeName: fixture.home.name,
      awayName: fixture.away.name,
      homeScore: Number(fixture.home.score) || 0,
      awayScore: Number(fixture.away.score) || 0,
    } : null;

    for (const vb of valueBets) {
      const stake = 10;
      const outcome = result
        ? evaluateLeg({ marketName: vb.market.name, selection: vb.market.selection }, result)
        : "pending";
      const actualReturn =
        outcome === "won" ? stake * vb.bookDecimalOdds : outcome === "void" ? stake : outcome === "lost" ? 0 : null;

      writes.valueBets.push({
        eventId:         fixture.id,
        leagueSlug:      fixture.leagueSlug,
        competitionName: fixture.leagueName,
        match:           `${fixture.home.name} vs ${fixture.away.name}`,
        matchDate:       fixture.date.slice(0, 10),
        marketName:      vb.market.name,
        selection:       vb.market.selection,
        oracleProb:      vb.oracleProbability,
        bookOdds:        vb.bookDecimalOdds,
        valueEdge:       vb.valueEdge,
        kellyStake:      vb.kellyStake,
        stake,
        potentialReturn: parseFloat((stake * vb.bookDecimalOdds).toFixed(2)),
        outcome,
        actualReturn,
        pnl:             actualReturn !== null ? actualReturn - stake : null,
        rankingMode,
      });
    }
  }

  // Rank-only and no-data outputs are visible for diagnosis, but must not be
  // persisted as ordinary prediction rows that downstream consumers could
  // mistake for betting-qualified picks.
  if (
    !prediction.registryFallback && !prediction.rankOnlyRanking && !prediction.noUsableEvidence &&
    prediction.qualification?.status === "betting-qualified"
  ) {
    writes.prediction = {
      matchLabel:       `${fixture.home.name} vs ${fixture.away.name}`,
      homeTeam:         fixture.home.name,
      awayTeam:         fixture.away.name,
      league:           fixture.leagueName,
      leagueSlug:       fixture.leagueSlug,
      eventId:          fixture.id,
      matchDate:        fixture.date.slice(0, 10),
      tournamentStage:  prediction.match.tournamentStage ?? "",
      topPick:          prediction.top1[0]?.name ?? "N/A",
      topHitRate:       prediction.top1[0]?.hitRate ?? 0,
      totalMarkets:     prediction.totalMarkets,
      qualifiedMarkets: prediction.qualifiedMarkets,
      dataCompleteness: prediction.match.dataCompletenessScore,
      result:           prediction,
    };
  }

  return { writes, boxscore };
}

/**
 * Write every mode's rows in ONE transaction (3 statements total, not 3 × modes).
 * Failures are logged and swallowed — a write must never fail the request.
 */
async function persistBatch(perMode: Map<RankingMode, PendingWrites>, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const performance = [...perMode.values()].map((w) => w.performance).filter((r): r is NewPerformance => r !== null);
  const valueBets   = [...perMode.values()].flatMap((w) => w.valueBets);
  const prediction  = [...perMode.values()].map((w) => w.prediction).filter((r): r is NewPrediction => r !== null);

  if (!performance.length && !valueBets.length && !prediction.length) return true;

  const assertActive = () => {
    if (signal?.aborted) throw new Error("Match route deadline expired during persistence.");
  };
  try {
    await db.transaction(async (tx) => {
      assertActive();
      if (performance.length) {
        await tx.insert(performanceLog).values(performance).onConflictDoNothing();
        assertActive();
      }
      if (valueBets.length) {
        await tx.insert(valueBetLog).values(valueBets);
        assertActive();
      }
      if (prediction.length) {
        await tx.insert(predictions).values(prediction);
        assertActive();
      }
    });
    return !signal?.aborted;
  } catch (e) {
    if (!signal?.aborted) console.error("[DIAGNOSTIC] /api/match persistBatch failed", e);
    return false;
  }
}

/**
 * Layer 1 + 2 + 3 bookmaker-odds enrichment. Shared across all four ranking
 * modes for a given fixture (the odds do not depend on which ranking engine
 * was used). Returns { bookOdds, multiBookOdds }.
 */
async function enrichBookmakerOdds(
  fixture: FixtureLite,
  summary: MatchSummaryLite,
  signal?: AbortSignal,
): Promise<{
  bookOdds: BookmakerOdds | null;
  multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
}> {
  // ── Bookmaker odds — layer 1: ESPN summary ───────────────────────────────────
  let bookOdds: BookmakerOdds | null = null;
  if (summary?.odds) {
    const o = summary.odds;
    bookOdds = {
      provider:  o.provider ?? "DraftKings",
      homeML:    o.homeML    ?? undefined,
      drawML:    o.drawML    ?? undefined,
      awayML:    o.awayML    ?? undefined,
      overUnder: o.overUnder ?? undefined,
    };
  }

  // ── Bookmaker odds — layer 2: ESPN pickcenter (richer, line history) ─────────
  try {
    const summaryRes = signal?.aborted ? null : await fetch(
      `${ESPN_BASE}/${fixture.leagueSlug}/summary?event=${fixture.id}`,
      { next: { revalidate: 300 }, signal },
    );
    if (summaryRes?.ok) {
      const raw = await summaryRes.json() as EspnSummaryWithPickcenter;
      const pc  = raw.pickcenter?.[0];
      if (pc) {
        bookOdds = {
          provider:       pc.provider?.name ?? bookOdds?.provider ?? "DraftKings",
          homeML:         pc.moneyline?.home?.close?.odds  ?? bookOdds?.homeML,
          drawML:         pc.moneyline?.draw?.close?.odds  ?? bookOdds?.drawML,
          awayML:         pc.moneyline?.away?.close?.odds  ?? bookOdds?.awayML,
          overUnder:      pc.overUnder                     ?? bookOdds?.overUnder,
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
    }
  } catch (error) {
    console.error("[DIAGNOSTIC] /api/match ESPN pickcenter fetch failed", {
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
      error,
    });
    // keep whatever odds we already have
  }

  // ── Bookmaker odds — layer 3: API-Football multi-book (optional) ─────────────
  const multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }> = [];
  if (fixture.state === "pre") {
    try {
      const apiFootballId = await searchFixture(
        fixture.home.name,
        fixture.away.name,
        fixture.date.slice(0, 10),
        signal,
      );
      if (apiFootballId) {
        const multiOdds = await getMultiBookOdds(apiFootballId, signal);
        if (multiOdds) {
          multiBookOdds.push(...multiOdds.bookmakers);
          // Prefer Pinnacle (sharpest market); fall back to first bookmaker
          const pinnacle = multiOdds.bookmakers.find((b) => b.bookmaker === "Pinnacle");
          const best     = pinnacle ?? multiOdds.bookmakers[0];
          if (best) {
            const toML = (dec: number) =>
              dec >= 2 ? (dec - 1) * 100 : -100 / (dec - 1);
            bookOdds = {
              ...(bookOdds ?? {}),
              provider: best.bookmaker,
              homeML:   toML(best.homeOdds),
              drawML:   toML(best.drawOdds),
              awayML:   toML(best.awayOdds),
            };
          }
        }
      }
    } catch (error) {
      console.error("[DIAGNOSTIC] /api/match API-Football odds enrichment failed", {
        eventId: fixture.id,
        error,
      });
      // API-Football is optional enrichment — never fail the request
    }
  }

  return { bookOdds, multiBookOdds };
}

/** Detect value bets for a given ranking mode's market set. */
function computeValueBets(
  prediction: EngineResult,
  bookOdds: BookmakerOdds | null,
  fixture: FixtureLite,
): ValueBet[] {
  // Rank-only and no-data outputs are never treated as value bets, even if a
  // rejected row elsewhere in the registry happens to match bookmaker odds.
  if (
    !bookOdds || fixture.state !== "pre" || prediction.registryFallback ||
    prediction.rankOnlyRanking || prediction.noUsableEvidence ||
    prediction.qualification?.status !== "betting-qualified"
  ) return [];
  return findValueBets(
    prediction.markets,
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
  winner: PredictedWinner | null;
  winnerProbability: number | null;
  scoreline: string | null;
  scorelineProbability: number | null;
  dataQuality: PredictionDataQuality;
}

/**
 * Additive response fields. The legacy flat Monte Carlo fields are retained
 * below for cached clients; the nested objects are the explicit API contract
 * consumed by the match-detail panel.
 */
export interface MatchPredictionExtras {
  /** Null when the model published no 1X2 markets to report from. */
  winningTeam: PredictedWinner | null;
  winningTeamProbability: number | null;
  expectedScoreline: string | null;
  expectedScorelineProbability: number;
  /** Existing Monte Carlo quality label. */
  dataQuality: "Real" | "Synthetic";
  top10Criteria?: Top10CriteriaPrediction;
  monteCarlo?: MonteCarloPrediction;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
}

/**
 * A usable goal λ for the simulation, or null. There is no default: a missing
 * λ means the engine produced nothing to simulate, and the caller must publish
 * an empty state rather than simulate 1.35 v 1.15 and label the result.
 */
function finiteLambda(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.min(5, value);
  }
  return null;
}

const TOP10_UNAVAILABLE_REASON = "No reliable prediction available — data quality insufficient.";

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
        xga: stats.homeXga,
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
        xga: stats.awayXga,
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
  const quality: PredictionDataQuality =
    ratio >= TOP10_COMPLETENESS_THRESHOLD ? "Real" : present > 0 ? "Mixed" : "Synthetic";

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
    const reason = missing.length
      ? `${TOP10_UNAVAILABLE_REASON} Missing fields: ${missing.join(", ")}.`
      : dataQuality === "Synthetic"
        ? "Stats aggregator returned no real match statistics; the data-quality gate requires real data."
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
  dataQuality: "Real" | "Synthetic",
): MatchPredictionExtras {
  const homeName = fixture.home.name;
  const awayName = fixture.away.name;
  const markets = prediction.markets ?? [];

  const findHit = (predicate: (name: string) => boolean): number | null => {
    const hit = markets.find((m) => predicate(m.name))?.hitRate;
    return typeof hit === "number" && Number.isFinite(hit) ? hit : null;
  };

  // No 0.33/0.34 defaults: when the model published no 1X2 lines there is
  // nothing to report, and the banner must stay empty.
  const pHome = findHit((n) => n === `Match Result: ${homeName} Win`);
  const pDraw = findHit((n) => n === "Match Result: Draw");
  const pAway = findHit((n) => n === `Match Result: ${awayName} Win`);

  let winningTeam: PredictedWinner | null = null;
  let winningTeamProbability: number | null = null;
  if (pHome !== null && pDraw !== null && pAway !== null) {
    winningTeam = "Home Win";
    winningTeamProbability = pHome;
    if (pDraw >= pHome && pDraw >= pAway) {
      winningTeam = "Draw";
      winningTeamProbability = pDraw;
    } else if (pAway >= pHome && pAway >= pDraw) {
      winningTeam = "Away Win";
      winningTeamProbability = pAway;
    }
  }

  let expectedScoreline: string | null = null;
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
    winningTeamProbability: winningTeamProbability === null ? null : round4(winningTeamProbability),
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
function applyApiPickQualification<T extends EngineResult>(
  prediction: T,
  top10Criteria: Top10CriteriaPrediction,
): T {
  const advancedMetrics = prediction.qualification?.advancedMetrics ?? assessAdvancedMetricQualification({
    statsFieldLifecycle: prediction.statsFieldLifecycle,
    deepStats: prediction.deepStats,
  });
  const primaryTop1 = prediction.top1[0];
  const primaryInputEvidenceEligible = Boolean(
    primaryTop1 &&
    (primaryTop1.inputEvidence?.status === "observed" || primaryTop1.inputEvidence?.status === "form-derived"),
  );
  const primaryBettingQualified = Boolean(
    primaryTop1 &&
    primaryInputEvidenceEligible &&
    !primaryTop1.rejected &&
    !prediction.registryFallback &&
    !prediction.rankOnlyRanking &&
    !prediction.match.fallbackMode &&
    top10Criteria.dataQuality === "Real" &&
    advancedMetrics.qualifies,
  );

  for (const pick of prediction.top10) {
    const bettingQualified = primaryBettingQualified && pick.id === primaryTop1?.id;
    const reasons = [
      prediction.rankOnlyRanking
        ? "Normal market-quality gates left no conventional picks; this list is ranked from evidence-backed markets only."
        : null,
      prediction.registryFallback
        ? "Usable evidence is zero across the registry; no betting-qualified pick is available."
        : null,
      prediction.match.fallbackMode ? "The match is marked fallback/low-confidence by the engine." : null,
      pick.inputEvidence?.status !== "observed" && pick.inputEvidence?.status !== "form-derived"
        ? "This market lacks observed or form-derived lambda lineage."
        : null,
      top10Criteria.dataQuality !== "Real" ? "The route-level Top-10 stats-coverage gate is not Real." : null,
      !advancedMetrics.qualifies ? `Advanced-stat threshold not met: ${advancedMetrics.reason}` : null,
      pick.rejected ? `Market quality gate rejected this pick: ${pick.rejectReason ?? "insufficient confidence evidence"}.` : null,
      pick.id !== primaryTop1?.id ? "Only the primary Top-1 may be betting-qualified." : null,
    ].filter((reason): reason is string => reason !== null);
    pick.qualification = {
      status: bettingQualified ? "betting-qualified" : "rank-only",
      reason: bettingQualified
        ? `Primary Top-1 passed the route and deep-stat gates: ${advancedMetrics.reason}`
        : reasons.join(" ") || "Rank-only display; not betting approval.",
    };
  }

  const status = prediction.top10.length === 0
    ? "no-data"
    : primaryBettingQualified
      ? "betting-qualified"
      : "rank-only";
  const reason = status === "no-data"
    ? prediction.noUsableEvidence
      ? "No usable evidence exists across the generated registry; ranking was withheld."
      : prediction.qualification?.reason ?? "No Top-10 pick is available after qualification and safety gates."
    : status === "betting-qualified"
      ? prediction.top1[0]?.qualification?.reason ?? "Primary Top-1 passed all qualification gates."
      : prediction.top10[0]?.qualification?.reason ?? "Rank-only output; not betting approval.";
  const qualification: PredictionQualification = { status, reason, advancedMetrics };
  return { ...prediction, qualification };
}

function enrichPredictionWithMonteCarlo(
  prediction: EngineResult,
  fixture: FixtureLite,
  top10Criteria: Top10CriteriaPrediction,
): EngineResult & MatchPredictionExtras {
  const completeness = prediction.match?.dataCompletenessScore ?? 100;
  const dataQuality: "Real" | "Synthetic" =
    prediction.match?.fallbackMode === true || completeness < 45
      ? "Synthetic"
      : "Real";

  // No goal λ available ⇒ no simulation. Simulating invented 1.35 v 1.15 λ and
  // publishing the result as the match's most likely scoreline is exactly the
  // fabrication the constitution forbids, so this falls through to the
  // market-derived extras (which themselves stay empty without 1X2 data).
  // An explicit null lambda means the real-data builder had insufficient
  // evidence. Do not bypass that status through a deep-stats fallback.
  const homeLambda = finiteLambda(prediction.lambdas?.["λ Home Goals"]);
  const awayLambda = finiteLambda(prediction.lambdas?.["λ Away Goals"]);

  try {
    if (homeLambda === null || awayLambda === null) {
      throw new Error("no goal λ to simulate");
    }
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
      // The simulation always returns a modal scoreline; if it somehow does
      // not, publish nothing rather than the 1-1 placeholder.
      expectedScoreline: top?.score ?? null,
      expectedScorelineProbability: round4(top?.probability ?? 0),
      dataQuality,
      top10Criteria,
      monteCarlo: {
        winner: winningTeam,
        winnerProbability: round4(winningTeamProbability),
        scoreline: top?.score ?? null,
        scorelineProbability: round4(top?.probability ?? 0),
        dataQuality,
      },
    };
    return { ...prediction, ...extras };
  } catch {
    const fallback = fallbackExtrasFromMarkets(prediction, fixture, dataQuality);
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

async function handlePostWithDeadline(
  req: Request,
  budget: RouteDeadline,
  onProgress?: MatchProgressSink,
): Promise<Response> {
  // Ranking mode: ?ranking=A|B|C|D|all — A = Classic 11-factor, B = 12-Factor,
  // C = Hybrid (A+B averaged), D = Consensus, "all" returns every mode in a single response.
  const rankingRequest = parseRankingMode(req);
  const isAll = rankingRequest === 'all';
  const rankingMode: RankingMode = isAll ? 'B' : rankingRequest;
  console.log("[DIAGNOSTIC] /api/match handler started", {
    rankingRequest,
    rankingModes: isAll ? ["A", "B", "C", "D"] : [rankingMode],
  });

  let fixture: FixtureLite;
  try {
    const body = await req.json() as { fixture?: FixtureLite };
    fixture = body.fixture as FixtureLite;
  } catch (error) {
    console.error("[DIAGNOSTIC] /api/match could not parse request JSON", error);
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!fixture?.id || !fixture?.leagueSlug || !fixture?.home || !fixture?.away) {
    console.error("[DIAGNOSTIC] /api/match rejected missing fixture data", {
      hasFixture: Boolean(fixture),
      hasId: Boolean(fixture?.id),
      hasLeagueSlug: Boolean(fixture?.leagueSlug),
      hasHome: Boolean(fixture?.home),
      hasAway: Boolean(fixture?.away),
    });
    return Response.json({ error: "Missing fixture data." }, { status: 400 });
  }
  console.log("[DIAGNOSTIC] /api/match fixture accepted", {
    eventId: fixture.id,
    leagueSlug: fixture.leagueSlug,
    state: fixture.state,
  });
  // Fixtures discovered through ESPN's comprehensive global scoreboard carry
  // the special `all` slug. ESPN supports it for summary/boxscore requests, so
  // accept it even though it is not a browsable league in our local catalog.
  if (fixture.leagueSlug !== "all" && !LEAGUE_MAP[fixture.leagueSlug]) {
    console.error("[DIAGNOSTIC] /api/match rejected unknown league", {
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
    });
    return Response.json({ error: "Unknown league." }, { status: 400 });
  }

  const fields: MatchRouteLifecycle["fields"] = {
    summary: routeFieldLifecycle("complete"),
    recent_form: routeFieldLifecycle("complete"),
    live_stats: routeFieldLifecycle("complete"),
    bookmaker_odds: routeFieldLifecycle("complete"),
    real_match_enrichment: routeFieldLifecycle("complete"),
    ranking_modes: {},
    persistence: routeFieldLifecycle("complete"),
  };
  const lifecycle = (): MatchRouteLifecycle => ({
    deadline_ms: budget.deadlineMs,
    elapsed_ms: Date.now() - budget.startedAt,
    deadline_expired: budget.signal.aborted,
    fields,
  });

  const summaryStartedAt = Date.now();
  emitProgress(onProgress, { type: "phase", phase: "summary", status: "fetching" });
  emitProgress(onProgress, { type: "source-started", source_name: "ESPN" });
  console.log("[DIAGNOSTIC] /api/match fetching ESPN summary", { eventId: fixture.id, leagueSlug: fixture.leagueSlug });
  const summaryOutcome = await budget.run(
    (signal) => fetchSummary(fixture.leagueSlug, fixture.id, { signal }),
    null,
  );
  const fetchedSummary = summaryOutcome.value;
  if (summaryOutcome.status !== "complete") fields.summary = routeFieldLifecycle(summaryOutcome.status);
  console.log("[DIAGNOSTIC] /api/match ESPN summary fetch completed", {
    eventId: fixture.id,
    found: Boolean(fetchedSummary),
    status: summaryOutcome.status,
    durationMs: Date.now() - summaryStartedAt,
  });
  emitProgress(onProgress, {
    type: "source-result",
    source_name: "ESPN",
    status: fetchedSummary ? "succeeded"
      : summaryOutcome.status === "deferred" ? "skipped"
        : summaryOutcome.status === "failed" ? "failed" : "no-data",
    detail: fetchedSummary ? "ESPN fixture summary returned."
      : summaryOutcome.status === "deferred" ? "ESPN summary was deferred by the request deadline."
        : summaryOutcome.status === "failed" ? "ESPN summary request failed."
          : "ESPN summary returned no data.",
    data_points: fetchedSummary ? 1 : 0,
  });
  emitProgress(onProgress, {
    type: "phase",
    phase: "summary",
    status: fetchedSummary ? "complete" : summaryOutcome.status === "complete" ? "no-data" : summaryOutcome.status,
  });

  const initialOdds = mergeMarketOdds(fetchedSummary?.odds ?? null, fixture.odds ?? null);
  const deferredEnrichment: RealMatchEnrichment = {
    odds: initialOdds,
    xg: null,
    marketPrices: [],
    attempts: [],
  };
  const formStartedAt = Date.now();
  console.log("[DIAGNOSTIC] /api/match starting form, live-stat, odds, and shared match enrichment", {
    eventId: fixture.id,
    leagueSlug: fixture.leagueSlug,
  });

  // These fixture-level enrichments can progress independently after summary.
  // Each races the same request deadline, so completed values are retained while
  // unfinished work is explicitly returned as Deferred/Pending.
  emitProgress(onProgress, { type: "phase", phase: "context", status: "fetching" });
  const [formOutcome, liveStatsOutcome, oddsOutcome, enrichmentOutcome, contextOutcome] = await Promise.all([
    budget.run(
      (signal) => loadOpenFootballRecentForm(fixture, fetchedSummary, fixture.date, { signal }),
      fetchedSummary,
    ),
    fixture.state === "in"
      ? budget.run((signal) => fetchBoxscore(fixture.leagueSlug, fixture.id, signal), null)
      : Promise.resolve({ value: null, status: "complete" as const }),
    budget.run(
      (signal) => enrichBookmakerOdds(fixture, fetchedSummary, signal),
      { bookOdds: null, multiBookOdds: [] },
    ),
    budget.run(
      (signal) => fetchRealMatchEnrichment(fixture, initialOdds, {
        needXg: true,
        needOdds: missingOddsSides(initialOdds).length > 0,
        pointInTime: false,
        signal,
      }),
      deferredEnrichment,
    ),
    budget.run(
      (signal) => fetchLiveContextSources(fixture, signal, (event: LiveContextSourceEvent) => {
        emitProgress(onProgress, { type: "source-event", sourceEvent: event });
      }),
      { fpl: null, weather: null, attempts: [] },
    ),
  ]);

  const summary = formOutcome.value;
  const liveStats = liveStatsOutcome.value;
  const { bookOdds, multiBookOdds } = oddsOutcome.value;
  const sharedEnrichment = enrichmentOutcome.value;
  const contextSources = contextOutcome.value;
  if (formOutcome.status !== "complete") fields.recent_form = routeFieldLifecycle(formOutcome.status);
  if (liveStatsOutcome.status !== "complete") fields.live_stats = routeFieldLifecycle(liveStatsOutcome.status);
  if (oddsOutcome.status !== "complete") fields.bookmaker_odds = routeFieldLifecycle(oddsOutcome.status);
  if (enrichmentOutcome.status !== "complete") fields.real_match_enrichment = routeFieldLifecycle(enrichmentOutcome.status);
  for (const attempt of sharedEnrichment.attempts) {
    emitProgress(onProgress, {
      type: "source-result",
      source_name: attempt.source,
      status: attempt.status === "used" ? "succeeded"
        : attempt.status === "error" ? "failed"
          : attempt.status === "skipped" ? "skipped" : "no-data",
      detail: attempt.detail,
      data_points: attempt.status === "used" ? 1 : 0,
    });
  }
  for (const attempt of contextSources.attempts) {
    console.log(`[DIAGNOSTIC] /api/match context source ${attempt.source}: ${attempt.status} — ${attempt.detail}`);
  }
  emitProgress(onProgress, {
    type: "phase",
    phase: "context",
    status: contextOutcome.status === "complete" ? "complete" : contextOutcome.status,
  });
  console.log("[DIAGNOSTIC] /api/match fixture enrichment completed", {
    eventId: fixture.id,
    foundSummary: Boolean(summary),
    foundLiveStats: Boolean(liveStats),
    hasBookOdds: Boolean(bookOdds),
    multiBookCount: multiBookOdds.length,
    enrichmentAttempts: sharedEnrichment.attempts.length,
    statuses: {
      form: formOutcome.status,
      liveStats: liveStatsOutcome.status,
      odds: oddsOutcome.status,
      matchEnrichment: enrichmentOutcome.status,
    },
    durationMs: Date.now() - formStartedAt,
  });

  // ── Run the engine for one (single mode) or four (all) ranking modes ────────
  // One fixture-scoped enrichment object is ready before any selector mode starts.
  const modes: RankingMode[] = isAll ? ['A', 'B', 'C', 'D'] : [rankingMode];
  const predictions = new Map<RankingMode, EngineResult>();
  const failedModes = new Set<RankingMode>();
  console.log("[DIAGNOSTIC] /api/match starting engine modes", {
    eventId: fixture.id,
    modes,
    sharedEnrichmentAttempts: sharedEnrichment.attempts.length,
  });
  emitProgress(onProgress, { type: "phase", phase: "oracle-sources", status: "fetching" });
  const modesOutcome = await budget.run(async (signal) => {
    await Promise.all(modes.map(async (mode) => {
      const modeStartedAt = Date.now();
      console.log("[DIAGNOSTIC] /api/match engine mode started", { eventId: fixture.id, mode });
      try {
        const result = await runEngineForMode(
          fixture,
          summary,
          liveStats,
          mode,
          sharedEnrichment,
          signal,
          (event) => emitProgress(onProgress, { type: "oracle-source-event", sourceEvent: event }),
        );
        if (signal.aborted) return;
        predictions.set(mode, result);
        console.log("[DIAGNOSTIC] /api/match engine mode completed", {
          eventId: fixture.id,
          mode,
          durationMs: Date.now() - modeStartedAt,
          marketCount: result.markets.length,
          top10Count: result.top10.length,
          hasDeepStats: Boolean(result.deepStats),
        });
      } catch (error) {
        if (!signal.aborted) failedModes.add(mode);
        console.error("[DIAGNOSTIC] /api/match engine mode failed", {
          eventId: fixture.id,
          mode,
          durationMs: Date.now() - modeStartedAt,
          error,
        });
      }
    }));
    return true;
  }, false);
  for (const mode of modes) {
    fields.ranking_modes[mode] = predictions.has(mode)
      ? routeFieldLifecycle("complete")
      : modesOutcome.status === "deferred"
        ? routeFieldLifecycle("deferred")
        : routeFieldLifecycle("failed");
  }
  emitProgress(onProgress, {
    type: "phase",
    phase: "oracle-sources",
    status: modesOutcome.status === "complete" ? "complete" : modesOutcome.status,
  });
  console.log("[DIAGNOSTIC] /api/match engine mode stage returned", {
    eventId: fixture.id,
    completedModes: [...predictions.keys()],
    deferredModes: modes.filter((mode) => fields.ranking_modes[mode]?.status === "deferred"),
    failedModes: [...failedModes],
  });

  // The Deep Statistics dashboard renders `prediction.deepStats` directly.
  // Gate the Top-10 banner from that same object; a separate aggregator-cache
  // peek can be empty even when the stats table is populated.
  const gateStats = predictions.get(rankingMode)?.deepStats ?? null;
  logTop10CriteriaGateSource(gateStats);
  const statsInspection = inspectTop10CriteriaFields(gateStats, fixture.state);
  logTop10CriteriaGate(statsInspection);
  const statsDataQuality = statsInspection.quality;

  // ── Server qualification (per ranking mode) ────────────────────────────────
  // Finalise route-level Top-10 quality and Rank-Only flags before value-bet
  // detection or persistence can consume a pick.
  const top10CriteriaByMode = new Map<RankingMode, Top10CriteriaPrediction>();
  const qualifiedByMode = new Map<RankingMode, EngineResult>();
  for (const mode of modes) {
    const pred = predictions.get(mode);
    if (!pred) {
      console.error("[DIAGNOSTIC] /api/match prediction missing during qualification", { eventId: fixture.id, mode });
      continue;
    }
    const top10Criteria = buildTop10Criteria(pred, fixture, statsDataQuality, mode, statsInspection);
    top10CriteriaByMode.set(mode, top10Criteria);
    const qualified = applyApiPickQualification(pred, top10Criteria);
    qualifiedByMode.set(mode, qualified);
    console.log("[DIAGNOSTIC] /api/match mode qualification completed", {
      eventId: fixture.id,
      mode,
      dataQuality: top10Criteria.dataQuality,
      predictionStatus: qualified.qualification?.status,
      top1Count: qualified.top1.length,
      top10Count: qualified.top10.length,
    });
  }

  // ── Value bet detection (per mode; rank-only picks are never actionable) ────
  const valueBetsByMode = new Map<RankingMode, ValueBet[]>();
  for (const mode of modes) {
    const pred = qualifiedByMode.get(mode);
    if (!pred) continue;
    const valueBets = computeValueBets(pred, bookOdds, fixture);
    valueBetsByMode.set(mode, valueBets);
    console.log("[DIAGNOSTIC] /api/match value-bet calculation completed", {
      eventId: fixture.id,
      mode,
      valueBetCount: valueBets.length,
    });
  }

  // ── Side effects (post-match evaluation + DB writes) per ranking mode ──────
  // Same behaviour as before — one row per (eventId, rankingMode) — but the
  // rows are BUILT here and written once, in a single transaction. Only a
  // server-qualified primary Top-1 can enter the ordinary prediction log.
  const writesByMode = new Map<RankingMode, PendingWrites>();
  const boxscores = new Map<RankingMode, Record<string, number> | null>();
  for (const mode of modes) {
    const pred = qualifiedByMode.get(mode);
    if (!pred) continue;
    console.log("[DIAGNOSTIC] /api/match building persistence rows", { eventId: fixture.id, mode });
    const vbs = valueBetsByMode.get(mode) ?? [];
    const rowsOutcome = await budget.run(
      (signal) => buildPersistRows(fixture, pred, mode, vbs, signal),
      { writes: emptyWrites(), boxscore: null },
    );
    if (rowsOutcome.status !== "complete") {
      fields.persistence = routeFieldLifecycle(rowsOutcome.status);
      break;
    }
    const { writes, boxscore } = rowsOutcome.value;
    writesByMode.set(mode, writes);
    boxscores.set(mode, boxscore);
    console.log("[DIAGNOSTIC] /api/match persistence rows built", {
      eventId: fixture.id,
      mode,
      valueBetRows: writes.valueBets.length,
      hasPredictionRow: Boolean(writes.prediction),
      hasPerformanceRow: Boolean(writes.performance),
      hasBoxscore: Boolean(boxscore),
    });
  }
  if (!budget.signal.aborted && fields.persistence.status === "complete") {
    console.log("[DIAGNOSTIC] /api/match persisting batch", { eventId: fixture.id, modes: [...writesByMode.keys()] });
    const persistenceOutcome = await budget.run(
      (signal) => persistBatch(writesByMode, signal),
      false,
    );
    if (persistenceOutcome.status !== "complete") fields.persistence = routeFieldLifecycle(persistenceOutcome.status);
    else if (!persistenceOutcome.value) fields.persistence = routeFieldLifecycle("failed");
    console.log("[DIAGNOSTIC] /api/match persistence batch returned", {
      eventId: fixture.id,
      status: persistenceOutcome.status,
    });
  } else if (budget.signal.aborted) {
    fields.persistence = routeFieldLifecycle("deferred");
  }

  // Monte Carlo is response-only, as before. Apply it after qualification and
  // persistence so its presentation fields never become part of an ordinary
  // prediction row in the database.
  const enrichedByMode = new Map<RankingMode, EngineResult & MatchPredictionExtras>();
  for (const mode of modes) {
    const pred = qualifiedByMode.get(mode);
    const top10Criteria = top10CriteriaByMode.get(mode);
    if (!pred || !top10Criteria) continue;
    enrichedByMode.set(mode, enrichPredictionWithMonteCarlo(pred, fixture, top10Criteria));
  }

  // ── ?ranking=all — completed modes are returned; unfinished modes stay Pending. ──
  const responseLifecycle = lifecycle();
  const partial = responseLifecycle.deadline_expired || [
    fields.summary,
    fields.recent_form,
    fields.live_stats,
    fields.bookmaker_odds,
    fields.real_match_enrichment,
    fields.persistence,
    ...Object.values(fields.ranking_modes),
  ].some((field) => field?.status !== "complete");

  if (isAll) {
    const rankings: Partial<Record<RankingMode, {
      prediction: EngineResult & Partial<MatchPredictionExtras>;
      boxscore: Record<string, number> | null;
      valueBets: ValueBet[];
      rankingMode: RankingMode;
    }>> = {};
    for (const mode of modes) {
      const prediction = enrichedByMode.get(mode) ?? predictions.get(mode);
      if (!prediction) continue;
      rankings[mode] = {
        prediction,
        boxscore:    boxscores.get(mode) ?? null,
        valueBets:   valueBetsByMode.get(mode) ?? [],
        rankingMode: mode,
      };
    }
    const defaultPrediction = enrichedByMode.get(rankingMode) ?? predictions.get(rankingMode);
    return Response.json({
      fixture,
      summary,
      bookOdds,
      multiBookOdds,
      rankings,
      lifecycle: responseLifecycle,
      partial,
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
  return Response.json({
    fixture,
    summary,
    prediction: singlePrediction ?? null,
    top10Criteria: enrichedByMode.get(singleMode)?.top10Criteria ?? null,
    monteCarlo: enrichedByMode.get(singleMode)?.monteCarlo ?? null,
    boxscore:   boxscores.get(singleMode) ?? null,
    bookOdds,
    valueBets:  valueBetsByMode.get(singleMode) ?? [],
    multiBookOdds,
    rankingMode: singleMode,
    lifecycle: responseLifecycle,
    partial,
  });
}

async function handlePost(
  req: Request,
  onProgress?: MatchProgressSink,
  deadlineMs = MATCH_JSON_ROUTE_DEADLINE_MS,
  disconnectSignal?: AbortSignal,
): Promise<Response> {
  const budget = createRouteDeadline(deadlineMs, [req.signal, ...(disconnectSignal ? [disconnectSignal] : [])]);
  try {
    return await handlePostWithDeadline(req, budget, onProgress);
  } finally {
    budget.dispose();
  }
}

const monitoredHandlePost = withMonitoring("api/match", handlePost);

function wantsEventStream(req: Request): boolean {
  const url = new URL(req.url);
  return url.searchParams.get("stream") === "1" ||
    (req.headers.get("accept") ?? "").split(",").some((value) => value.trim().toLowerCase().startsWith("text/event-stream"));
}

function matchEventStream(req: Request, ranking: string): Response {
  const encoder = new TextEncoder();
  const disconnect = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (event: string, data: unknown): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
          disconnect.abort();
        }
      };
      const heartbeat = setInterval(() => {
        if (!closed) {
          try {
            controller.enqueue(encoder.encode(": keep-alive\n\n"));
          } catch {
            closed = true;
            disconnect.abort();
          }
        }
      }, 15_000);

      send("manifest", {
        budget_ms: MATCH_STREAM_ROUTE_DEADLINE_MS,
        per_source_timeout_ms: 60_000,
        sources: getOracleSourceManifestSnapshot(),
      });
      send("progress", { type: "phase", phase: "request", status: "starting" });

      void monitoredHandlePost(
        req,
        (event: MatchProgressEvent) => send("progress", event),
        MATCH_STREAM_ROUTE_DEADLINE_MS,
        disconnect.signal,
      ).then(async (response) => {
        let payload: unknown;
        const text = await response.text();
        try {
          payload = text ? JSON.parse(text) as unknown : null;
        } catch {
          payload = { error: "The match route returned a non-JSON response." };
        }
        const payloadRecord = typeof payload === "object" && payload !== null
          ? payload as Record<string, unknown>
          : {};
        if (!response.ok || typeof payloadRecord.error === "string") {
          send("error", { status: response.status, ...payloadRecord });
          return;
        }
        send("rankings", payload);
        send("complete", {
          status: response.status,
          partial: payloadRecord.partial ?? false,
          lifecycle: payloadRecord.lifecycle ?? null,
          ranking,
        });
      }).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : "The match stream failed unexpectedly.";
        send("error", { status: 500, error: detail });
      }).finally(() => {
        clearInterval(heartbeat);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // The client may have cancelled while the final event was queued.
          }
        }
      });
    },
    cancel() {
      disconnect.abort();
    },
  });
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function POST(req: Request): Promise<Response> {
  const requestStartedAt = Date.now();
  const ranking = new URL(req.url).searchParams.get("ranking") ?? "default";
  console.log("[DIAGNOSTIC] /api/match request received", {
    method: req.method,
    ranking,
    stream: wantsEventStream(req),
  });

  if (wantsEventStream(req)) return matchEventStream(req, ranking);

  try {
    const response = await monitoredHandlePost(req);
    const responseDetails = {
      status: response.status,
      ok: response.ok,
      ranking,
      durationMs: Date.now() - requestStartedAt,
    };
    if (!response.ok) {
      console.error("[DIAGNOSTIC] /api/match returned non-success response", responseDetails);
    } else {
      console.log("[DIAGNOSTIC] /api/match response returned", responseDetails);
    }
    return response;
  } catch (error) {
    console.error("[DIAGNOSTIC] /api/match POST wrapper threw", {
      ranking,
      durationMs: Date.now() - requestStartedAt,
      error,
    });
    throw error;
  }
}
