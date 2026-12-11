"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import type { EngineResult, Market, DeepStatsVector, DeepStatsValueKey } from "@/lib/engine/types";
import type { CanonicalMetricKey } from "@/lib/data/oracleContract";
import type { StatField } from "@/lib/data/types";
import type { FixtureLite, MatchSummary, TeamForm } from "@/lib/espn";
import type { BookmakerOdds } from "@/lib/engine/value";
import { formatStat } from "@/lib/utils";
import {
  assessAdvancedMetricQualification,
  REQUIRED_ADVANCED_METRIC_COUNT,
} from "@/lib/engine/qualification";
import { OracleFieldLifecyclePanel } from "./OracleFieldLifecyclePanel";
import {
  ConfidenceBar,
  formatFixed,
  formatPercentPoints,
  formatUtcDateTime,
  formatUtcTime,
  GradeBadge,
  MarketTable,
  Section,
  TeamBadge,
} from "./ui";
import { EventIcon, IconTrophy, OutcomeBadge } from "./Icons";
import { CHIP, CHIP_OFF, CHIP_ON_AMBER, CHIP_ON_EMERALD, CHIP_ON_ROSE, OUTLINE_NEUTRAL } from "./design";

function getActualStat(
  marketName: string,
  fx: FixtureLite,
  bs?: Record<string, number> | null
): string | null {
  const hScore = Number(fx.home.score) || 0;
  const aScore = Number(fx.away.score) || 0;
  const hn = fx.home.name;
  const an = fx.away.name;

  if (marketName.includes("Total Goals")) return String(hScore + aScore);
  if (marketName.includes(`${hn} Goals`)) return String(hScore);
  if (marketName.includes(`${an} Goals`)) return String(aScore);
  if (marketName === "Both Teams To Score") return hScore > 0 && aScore > 0 ? "Yes" : "No";
  if (marketName.includes("Clean Sheet")) {
    return marketName.includes(hn) ? (aScore === 0 ? "Yes" : "No") : (hScore === 0 ? "Yes" : "No");
  }

  if (!bs) return null;

  if (marketName.includes("Total Shots") && !marketName.includes("SOT")) return String((bs.homeShots ?? 0) + (bs.awayShots ?? 0));
  if (marketName.includes(`${hn} Shots`) && !marketName.includes("SOT")) return String(bs.homeShots ?? 0);
  if (marketName.includes(`${an} Shots`) && !marketName.includes("SOT")) return String(bs.awayShots ?? 0);
  if (marketName.includes("Total SOT")) return String((bs.homeSot ?? 0) + (bs.awaySot ?? 0));
  if (marketName.includes(`${hn} SOT`)) return String(bs.homeSot ?? 0);
  if (marketName.includes(`${an} SOT`)) return String(bs.awaySot ?? 0);
  if (marketName.includes("Total Corners")) return String((bs.homeCorners ?? 0) + (bs.awayCorners ?? 0));
  if (marketName.includes(`${hn} Corners`)) return String(bs.homeCorners ?? 0);
  if (marketName.includes(`${an} Corners`)) return String(bs.awayCorners ?? 0);
  if (marketName.includes("Total Cards")) return String((bs.homeCards ?? 0) + (bs.awayCards ?? 0));
  if (marketName.includes(`${hn} Cards`)) return String(bs.homeCards ?? 0);
  if (marketName.includes(`${an} Cards`)) return String(bs.awayCards ?? 0);
  if (marketName.includes("Total Offsides")) return String((bs.homeOffsides ?? 0) + (bs.awayOffsides ?? 0));
  if (marketName.includes(`${hn} GK Saves`)) return String(bs.homeSaves ?? 0);
  if (marketName.includes(`${an} GK Saves`)) return String(bs.awaySaves ?? 0);
  if (marketName.includes("Total Saves")) return String((bs.homeSaves ?? 0) + (bs.awaySaves ?? 0));
  if (marketName.includes("Total Fouls")) return bs.homeFouls != null ? String((bs.homeFouls ?? 0) + (bs.awayFouls ?? 0)) : null;
  if (marketName.includes("Throw-ins")) return "N/A";
  if (marketName.includes("Aerial") || marketName.includes("Dribbles")) return "N/A";

  return null;
}

// ─── Ranking factors toggle (additive — hidden when a pick has no factors) ───

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function factorBarColor(v: number): string {
  if (v >= 0.85) return "bg-emerald-400";
  if (v >= 0.70) return "bg-amber-400";
  if (v >= 0.55) return "bg-cyan-400";
  return "bg-rose-400";
}

function PickQualificationBadge({
  qualified,
  title,
}: {
  qualified: boolean;
  title: string;
}) {
  return (
    <span
      data-testid="pick-qualification-badge"
      data-qualification={qualified ? "betting-qualified" : "rank-only"}
      title={title}
      className={`inline-flex rounded-full border px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider ${
        qualified
          ? "border-emerald-400/40 bg-emerald-400/10 text-emerald-200"
          : "border-amber-400/40 bg-amber-400/10 text-amber-200"
      }`}
    >
      {qualified ? "BETTING-QUALIFIED" : "RANK-ONLY / LOW CONFIDENCE"}
    </span>
  );
}

type DeepStatQualificationMetric = "xG" | "xGA" | "shots on target";

interface DeepStatQualificationEvidence {
  metric: DeepStatQualificationMetric;
  sources: string[];
}

function deepStatQualificationEvidence(result: EnrichedEngineResult): DeepStatQualificationEvidence[] {
  return assessAdvancedMetricQualification({
    statsFieldLifecycle: result.statsFieldLifecycle,
    deepStats: result.deepStats,
  }).metrics
    .filter(({ status }) => status === "observed")
    .map(({ metric, sources }) => ({
      metric: metric === "team_xG" ? "xG"
        : metric === "team_xGA" ? "xGA"
          : "shots on target",
      sources,
    }));
}

function formatDeepStatQualification(evidence: readonly DeepStatQualificationEvidence[]): string {
  const qualifiedMetrics = evidence.map(({ metric, sources }) => `${metric} (${sources.join(", ")})`);
  return `${evidence.length}/3 qualifying observed metrics; ${REQUIRED_ADVANCED_METRIC_COUNT} required` +
    (qualifiedMetrics.length ? `: ${qualifiedMetrics.join("; ")}` : ". No eligible live/Python-scraper provenance was reported.");
}

function RankingFactorsToggle({ market }: { market: Market }) {
  const [open, setOpen] = useState(false);
  const factors = market.factors;

  // Optional by design: picks without a factor breakdown render nothing.
  if (!factors || Object.keys(factors).length === 0) return null;

  const entries = Object.entries(factors);
  const composite = market.compositeScore;

  return (
    <div>
      <button
        onClick={() => setOpen((o) => !o)}
        className={`${CHIP} ${open ? CHIP_ON_AMBER : CHIP_OFF} px-3 py-1 text-xs font-semibold`}
      >
        {open ? "Hide Ranking Factors ▴" : "Show Ranking Factors ▾"}
      </button>

      {open && (
        <div className="mt-3 rounded-lg border border-slate-700 bg-[#0F1117] p-3">
          <div className="mb-2 flex items-center justify-between font-mono text-[11px] uppercase tracking-wider text-slate-400">
            <span>{Object.keys(factors).length === 11 ? '11-Factor Classic Breakdown' : '12-Factor Ranking Breakdown'}</span>
            {isFiniteNumber(composite) ? (
              <span className="text-amber-300 font-bold">
                Composite: {formatPercentPoints(composite, 0)}
              </span>
            ) : null}
          </div>
          <ul className="space-y-1.5">
            {entries.map(([name, value]) => {
              const finiteValue = isFiniteNumber(value)
                ? Math.min(1, Math.max(0, value))
                : null;
              return (
                <li key={name} className="flex items-center gap-2 text-xs">
                  <span className="w-44 shrink-0 truncate text-slate-300 font-mono">{name}</span>
                  <span className="flex-1 h-2 rounded-full bg-slate-800 overflow-hidden">
                    {finiteValue !== null ? (
                      <span
                        className={`block h-full rounded-full ${factorBarColor(finiteValue)}`}
                        style={{ width: `${Math.round(finiteValue * 100)}%` }}
                      />
                    ) : null}
                  </span>
                  <span className="w-12 shrink-0 text-right font-mono font-bold text-slate-200">
                    {finiteValue !== null ? `${formatStat(finiteValue * 100, 0)}%` : "Insufficient Data"}
                  </span>
                </li>
              );
            })}
          </ul>
          <p className="mt-2 text-[10px] text-slate-500 font-mono">
            Unavailable factors are excluded and their weight redistributed — real data only.
          </p>
        </div>
      )}
    </div>
  );
}

// ─── Match prediction banner (Top 10 Criteria + Monte Carlo) ────────────────

type PredictionDataQuality = "Real" | "Mixed" | "Synthetic";

type Top10CriteriaPrediction = {
  winner: PredictedWinnerLabel | null;
  winnerProbability: number | null;
  scoreline: string | null;
  scorelineProbability: number | null;
  dataQuality: PredictionDataQuality | null;
  available: boolean;
  reason: string | null;
};

type MonteCarloPrediction = {
  winner: PredictedWinnerLabel | null;
  winnerProbability: number | null;
  scoreline: string | null;
  scorelineProbability: number | null;
  dataQuality: PredictionDataQuality;
};

function formatProbPct(prob: number): string {
  if (!isFiniteNumber(prob)) return "—";
  return `${formatStat(Math.min(1, Math.max(0, prob)) * 100, 1)}%`;
}

function getVerificationSummary(result: EngineResult | null): {
  hitCount: number;
  evaluatedCount: number;
  accuracy: number;
} | null {
  const hitCount = result?.hitCount;
  const evaluatedCount = result?.evaluatedCount;
  if (
    !isFiniteNumber(hitCount) ||
    !isFiniteNumber(evaluatedCount) ||
    !Number.isInteger(hitCount) ||
    !Number.isInteger(evaluatedCount) ||
    hitCount < 0 ||
    evaluatedCount <= 0 ||
    hitCount > evaluatedCount
  ) return null;
  const accuracy = (hitCount / evaluatedCount) * 100;
  return isFiniteNumber(accuracy) ? { hitCount, evaluatedCount, accuracy } : null;
}

function winnerDisplayName(
  winningTeam: PredictedWinnerLabel,
  fixture: FixtureLite,
): string {
  if (winningTeam === "Home Win") return fixture.home.name;
  if (winningTeam === "Away Win") return fixture.away.name;
  return "Draw";
}

function dataQualityBadgeClass(quality: PredictionDataQuality): string {
  if (quality === "Real") {
    return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
  }
  if (quality === "Mixed") {
    return "border-cyan-500/40 bg-cyan-500/15 text-cyan-300";
  }
  return "border-amber-500/40 bg-amber-500/15 text-amber-300";
}

/** Small scoreboard SVG icon (no emojis) for the expected-score tile. */
function ScoreboardIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="text-cyan-300"
      aria-hidden="true"
    >
      <rect x="2" y="4" width="20" height="13" rx="2" />
      <line x1="12" y1="4" x2="12" y2="17" />
      <line x1="6.5" y1="9" x2="9.5" y2="9" />
      <line x1="6.5" y1="12.5" x2="9.5" y2="12.5" />
      <line x1="14.5" y1="9" x2="17.5" y2="9" />
      <line x1="14.5" y1="12.5" x2="17.5" y2="12.5" />
      <line x1="8" y1="17" x2="8" y2="20" />
      <line x1="16" y1="17" x2="16" y2="20" />
    </svg>
  );
}

function fallbackMonteCarloFromMarkets(
  result: EnrichedEngineResult,
  fixture: FixtureLite,
): MonteCarloPrediction | null {
  const markets = result.markets ?? [];
  if (markets.length === 0) return null;

  const hitFor = (name: string): number | null => {
    const hit = markets.find((m) => m.name === name)?.hitRate;
    return typeof hit === "number" && Number.isFinite(hit) ? hit : null;
  };

  const pHome = hitFor(`Match Result: ${fixture.home.name} Win`);
  const pDraw = hitFor("Match Result: Draw");
  const pAway = hitFor(`Match Result: ${fixture.away.name} Win`);
  if (pHome === null && pDraw === null && pAway === null) return null;

  const h = pHome ?? 0;
  const d = pDraw ?? 0;
  const a = pAway ?? 0;
  let winner: PredictedWinnerLabel = "Home Win";
  let winnerProbability = h;
  if (d >= h && d >= a) {
    winner = "Draw";
    winnerProbability = d;
  } else if (a >= h && a >= d) {
    winner = "Away Win";
    winnerProbability = a;
  }

  // No 1-1 placeholder: the scoreline stays null (and the tile hidden) unless a
  // Correct Score market actually carries probability mass.
  let scoreline: string | null = null;
  let scorelineProbability = 0;
  for (const market of markets) {
    if (!market.name.startsWith("Correct Score ")) continue;
    const score = market.name.replace("Correct Score ", "");
    if (!/^\d+-\d+$/.test(score)) continue;
    if (market.hitRate > scorelineProbability) {
      scoreline = score;
      scorelineProbability = market.hitRate;
    }
  }
  if (scoreline === null || scorelineProbability <= 0) return null;

  return {
    winner,
    winnerProbability,
    scoreline,
    scorelineProbability,
    dataQuality: result.dataQuality ?? (result.match?.fallbackMode ? "Synthetic" : "Real"),
  };
}

function resolveMonteCarloPrediction(
  result: EnrichedEngineResult,
  fixture: FixtureLite,
): MonteCarloPrediction | null {
  const nested = result.monteCarlo;
  if (
    nested &&
    (nested.winner === "Home Win" || nested.winner === "Draw" || nested.winner === "Away Win") &&
    isFiniteNumber(nested.winnerProbability) &&
    typeof nested.scoreline === "string" &&
    /^\d+-\d+$/.test(nested.scoreline) &&
    isFiniteNumber(nested.scorelineProbability)
  ) {
    return nested;
  }

  if (
    (result.winningTeam === "Home Win" || result.winningTeam === "Draw" || result.winningTeam === "Away Win") &&
    isFiniteNumber(result.winningTeamProbability) &&
    typeof result.expectedScoreline === "string" &&
    /^\d+-\d+$/.test(result.expectedScoreline) &&
    isFiniteNumber(result.expectedScorelineProbability)
  ) {
    return {
      winner: result.winningTeam,
      winnerProbability: result.winningTeamProbability,
      scoreline: result.expectedScoreline,
      scorelineProbability: result.expectedScorelineProbability,
      dataQuality: result.dataQuality ?? (result.match?.fallbackMode ? "Synthetic" : "Real"),
    };
  }

  return fallbackMonteCarloFromMarkets(result, fixture);
}

function resolveTop10Criteria(result: EnrichedEngineResult): Top10CriteriaPrediction {
  if (result.top10Criteria) return result.top10Criteria;
  return {
    winner: null,
    winnerProbability: null,
    scoreline: null,
    scorelineProbability: null,
    dataQuality: null,
    available: false,
    reason: "Top 10 Criteria is unavailable for this cached response.",
  };
}

function PredictionCards({
  winner,
  winnerProbability,
  scoreline,
  scorelineProbability,
  fixture,
  footerWinner,
  footerScore,
}: {
  winner: PredictedWinnerLabel;
  winnerProbability: number;
  scoreline: string;
  scorelineProbability: number;
  fixture: FixtureLite;
  footerWinner: string;
  footerScore: string;
}) {
  const winnerName = winnerDisplayName(winner, fixture);
  return (
    <div className="grid grid-cols-1 gap-3 p-4 pt-2 sm:grid-cols-2 sm:items-stretch">
      <div className="flex items-center gap-3 rounded-lg border border-white/[0.08] bg-white/[0.03] p-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-amber-400/40 bg-amber-400/10">
          <IconTrophy size={18} />
        </span>
        <div className="min-w-0">
          <div className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
            Predicted Winner
          </div>
          <div className="truncate text-lg font-extrabold text-slate-100 sm:text-xl">
            {winnerName}{" "}
            <span className="font-mono text-base font-bold text-amber-300 sm:text-lg">
              ({formatProbPct(winnerProbability)})
            </span>
          </div>
          <div className="font-mono text-[10px] text-slate-500">
            {winner} · {footerWinner}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-3 rounded-lg border border-white/[0.08] bg-white/[0.03] p-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-cyan-400/40 bg-cyan-400/10">
          <ScoreboardIcon size={18} />
        </span>
        <div className="min-w-0">
          <div className="font-mono text-[11px] uppercase tracking-wider text-slate-400">
            Expected Score
          </div>
          <div className="font-mono text-lg font-extrabold text-slate-100 sm:text-xl">
            {scoreline}{" "}
            <span className="text-base font-bold text-cyan-300 sm:text-lg">
              ({formatProbPct(scorelineProbability)})
            </span>
          </div>
          <div className="font-mono text-[10px] text-slate-500">
            Most likely scoreline · {footerScore}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Two stacked model sections. Top 10 Criteria is selector-backed; Monte Carlo
 * remains the existing raw simulation output and is never used as a fallback
 * for the criteria values.
 */
function Top10PredictionBanner({
  result,
  fixture,
}: {
  result: EnrichedEngineResult;
  fixture: FixtureLite;
}) {
  const criteria = resolveTop10Criteria(result);
  const monteCarlo = resolveMonteCarloPrediction(result, fixture);
  const criteriaReady = Boolean(
    criteria.available &&
      criteria.winner &&
      criteria.scoreline &&
      isFiniteNumber(criteria.winnerProbability) &&
      isFiniteNumber(criteria.scorelineProbability),
  );
  if (!monteCarlo && !criteriaReady) return null;

  // A passing Top-10 field gate (Real data) owns the badge so the winner /
  // scoreline cards render with REAL. Mixed/Synthetic only win the badge
  // when the criteria section itself is hidden.
  const badgeQuality: PredictionDataQuality = criteriaReady
    ? (criteria.dataQuality ?? "Real")
    : (criteria.dataQuality ?? monteCarlo?.dataQuality ?? "Synthetic");
  const qualityTitle =
    badgeQuality === "Real"
      ? "Prediction grounded in real match data"
      : badgeQuality === "Mixed"
        ? "Prediction grounded in partially available real data"
        : "Prediction from league-average fallback (limited real data)";

  return (
    <div className="mb-4 overflow-hidden rounded-xl border border-amber-400/30 bg-gradient-to-r from-slate-900/90 via-slate-900/70 to-amber-950/30 shadow-lg shadow-black/30 backdrop-blur-xl">
      <div className="h-px bg-gradient-to-r from-transparent via-amber-400/60 to-transparent" />
      <div className="flex items-center justify-between gap-2 px-4 pt-3">
        <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-amber-300/80">
          MODEL PREDICTION
        </span>
        <span
          className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider ${dataQualityBadgeClass(badgeQuality)}`}
          title={qualityTitle}
        >
          {badgeQuality}
        </span>
      </div>

      <section className="border-b border-amber-300/15 px-1 pb-1" aria-labelledby="top10-criteria-heading">
        <div className="px-3 pt-3 font-mono text-[10px] font-bold uppercase tracking-widest text-amber-300">
          <span id="top10-criteria-heading">TOP 10 CRITERIA</span>
        </div>
        {criteria.available &&
        criteria.winner &&
        criteria.scoreline &&
        isFiniteNumber(criteria.winnerProbability) &&
        isFiniteNumber(criteria.scorelineProbability) ? (
          <PredictionCards
            winner={criteria.winner}
            winnerProbability={criteria.winnerProbability}
            scoreline={criteria.scoreline}
            scorelineProbability={criteria.scorelineProbability}
            fixture={fixture}
            footerWinner="12-factor selector"
            footerScore="Top 10 selector"
          />
        ) : (
          <div className="m-3 rounded-lg border border-slate-700/70 bg-slate-950/35 p-4 text-center">
            <div className="font-semibold text-slate-300">No reliable prediction available — data quality insufficient.</div>
            <div className="mt-1 font-mono text-[10px] leading-relaxed text-slate-500">
              {criteria.reason ?? "The Top 10 gates did not produce a reliable outcome."}
            </div>
          </div>
        )}
      </section>

      {monteCarlo?.winner && monteCarlo.scoreline &&
      monteCarlo.winnerProbability !== null && monteCarlo.scorelineProbability !== null ? (
        <section aria-labelledby="monte-carlo-heading">
          <div className="px-4 pt-3 font-mono text-[10px] font-bold uppercase tracking-widest text-slate-400">
            <span id="monte-carlo-heading">MONTE CARLO</span>
          </div>
          <PredictionCards
            winner={monteCarlo.winner}
            winnerProbability={monteCarlo.winnerProbability}
            scoreline={monteCarlo.scoreline}
            scorelineProbability={monteCarlo.scorelineProbability}
            fixture={fixture}
            footerWinner="Monte Carlo 1X2"
            footerScore="Monte Carlo"
          />
        </section>
      ) : null}
    </div>
  );
}

interface ValueBetData {
  market: { name: string; selection: string; hitRate: number; family: string };
  oracleProbability: number;
  bookImpliedProbability: number;
  valueEdge: number;
  bookDecimalOdds: number;
  kellyStake: number;
  expectedROI: number;
  clvDirection: "STEAM" | "DRIFT" | "STABLE" | null;
  provider: string;
}

type RankingMode = 'A' | 'B' | 'C' | 'D';

/** Predicted 1X2 outcome label from the Monte Carlo enrichment. */
type PredictedWinnerLabel = "Home Win" | "Draw" | "Away Win";

/**
 * Engine result plus the additive Monte Carlo extras attached by
 * `/api/match` (winningTeam / expectedScoreline). All extras are optional so
 * cached payloads from before the upgrade still render via the market fallback.
 */
interface EnrichedEngineResult extends EngineResult {
  winningTeam?: PredictedWinnerLabel;
  winningTeamProbability?: number;
  expectedScoreline?: string;
  expectedScorelineProbability?: number;
  dataQuality?: "Real" | "Mixed" | "Synthetic";
  top10Criteria?: Top10CriteriaPrediction;
  monteCarlo?: MonteCarloPrediction;
}

/** A single ranking mode's prediction, plus its mode-specific value bets / boxscore. */
interface RankingPayload {
  prediction: EnrichedEngineResult;
  boxscore: Record<string, number> | null;
  valueBets: ValueBetData[];
}

/**
 * Response shape for the `?ranking=all` endpoint variant. Shared fields
 * (fixture, summary, bookOdds, multiBookOdds) live at the top level; the
 * per-mode prediction / boxscore / valueBets live under `rankings`.
 */
interface RouteFieldLifecycle {
  status: "complete" | "deferred" | "failed";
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

const MATCH_DETAIL_RANKING_MODES: readonly RankingMode[] = ["A", "B", "C", "D"];

interface MatchAllRankingsResponse {
  fixture: FixtureLite;
  summary: MatchSummary | null;
  bookOdds: BookmakerOdds | null;
  multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
  rankings: Partial<Record<RankingMode, RankingPayload>>;
  lifecycle?: MatchRouteLifecycle;
  partial?: boolean;
}

// ─── In-memory cache (per-eventId, 30-minute TTL) ────────────────────────────

const RANKINGS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

/** One cached entry — shared fields + every mode's prediction payload. */
interface CachedRankings {
  fixture: FixtureLite;
  summary: MatchSummary | null;
  bookOdds: BookmakerOdds | null;
  multiBookOdds: MatchAllRankingsResponse["multiBookOdds"];
  rankings: Partial<Record<RankingMode, RankingPayload>>;
  lifecycle?: MatchRouteLifecycle;
  partial?: boolean;
  /** Epoch ms when this entry was last (re)hydrated from the API. */
  timestamp: number;
}

const rankingsCache: Map<string, CachedRankings> = (typeof globalThis !== "undefined"
  ? (globalThis as { __matchDetailRankingsCache?: Map<string, CachedRankings> }).__matchDetailRankingsCache
  : undefined) ?? new Map<string, CachedRankings>();

if (typeof globalThis !== "undefined") {
  (globalThis as { __matchDetailRankingsCache?: Map<string, CachedRankings> }).__matchDetailRankingsCache = rankingsCache;
}

function getCachedRankings(eventId: string): CachedRankings | null {
  const entry = rankingsCache.get(eventId);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > RANKINGS_CACHE_TTL_MS) {
    rankingsCache.delete(eventId);
    return null;
  }
  return entry;
}

function setCachedRankings(entry: CachedRankings): void {
  rankingsCache.set(entry.fixture.id, entry);
}

type LiveOracleSourceStatus =
  | "pending"
  | "fetching"
  | "succeeded"
  | "no-data"
  | "failed"
  | "timeout"
  | "skipped"
  | "credential-unavailable"
  | "requires-scraping-infrastructure"
  | "integration-unavailable"
  | "not-attempted";

interface LiveOracleSource {
  id: string;
  name: string;
  group: string;
  integration: string;
  status: LiveOracleSourceStatus;
  message: string;
  sourceNames?: string[];
}

interface LiveOracleFeedLog {
  id: number;
  time: string;
  source: string;
  status: LiveOracleSourceStatus;
  detail: string;
}

interface LiveOracleFeedState {
  sources: LiveOracleSource[];
  logs: LiveOracleFeedLog[];
  phase: string;
  elapsedMs: number;
  budgetMs: number;
  perSourceTimeoutMs: number;
}

const LIVE_ORACLE_STATUS_LABEL: Record<LiveOracleSourceStatus, string> = {
  pending: "Pending",
  fetching: "Fetching",
  succeeded: "Success",
  "no-data": "No data",
  failed: "Failed",
  timeout: "Timed out",
  skipped: "Skipped",
  "credential-unavailable": "Credential unavailable",
  "requires-scraping-infrastructure": "Scraping infrastructure required",
  "integration-unavailable": "Integration unavailable",
  "not-attempted": "Not attempted",
};

function liveOracleStatusClass(status: LiveOracleSourceStatus): string {
  switch (status) {
    case "succeeded": return "border-emerald-500/40 bg-emerald-500/10 text-emerald-300";
    case "fetching": return "border-amber-400/40 bg-amber-400/10 text-amber-200 animate-pulse";
    case "failed":
    case "timeout": return "border-rose-500/40 bg-rose-500/10 text-rose-300";
    case "credential-unavailable":
    case "requires-scraping-infrastructure":
    case "integration-unavailable": return "border-violet-400/30 bg-violet-400/10 text-violet-200";
    case "no-data":
    case "skipped":
    case "not-attempted": return "border-slate-600 bg-slate-800 text-slate-400";
    default: return "border-sky-400/30 bg-sky-400/10 text-sky-200";
  }
}

export function LiveOracleFeed({
  feed,
  loading,
}: {
  feed: LiveOracleFeedState;
  loading: boolean;
}) {
  const total = feed.sources.length;
  const resolved = feed.sources.filter((source) => source.status !== "pending" && source.status !== "fetching").length;
  const succeeded = feed.sources.filter((source) => source.status === "succeeded").length;
  const failed = feed.sources.filter((source) => source.status === "failed" || source.status === "timeout").length;
  const percent = total === 0 ? 0 : Math.round((resolved / total) * 100);
  const groups = [...new Set(feed.sources.map((source) => source.group))];

  return (
    <details open={loading} className="mb-4 overflow-hidden rounded-xl border border-amber-400/25 bg-slate-950/80 shadow-lg shadow-black/20">
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-3 px-4 py-3 marker:hidden">
        <span className={`inline-block h-2.5 w-2.5 rounded-full ${loading ? "animate-pulse bg-amber-300" : "bg-emerald-400"}`} />
        <span className="font-mono text-xs font-bold uppercase tracking-[0.16em] text-amber-200">
          Live Oracle Feed
        </span>
        <span className="text-[11px] text-slate-400">{feed.phase}</span>
        <span className="ml-auto font-mono text-[10px] text-slate-400">
          {resolved}/{total} resolved · {succeeded} success · {failed} failed
        </span>
      </summary>
      <div className="border-t border-slate-800 px-4 pb-4 pt-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
          <span>Aggregate source progress · {percent}%</span>
          <span>Global {Math.round(feed.budgetMs / 1000)}s · per source ≤ {Math.round(feed.perSourceTimeoutMs / 1000)}s · elapsed {Math.floor(feed.elapsedMs / 1000)}s</span>
        </div>
        <div className="mb-4 h-1.5 overflow-hidden rounded-full bg-slate-800" role="progressbar" aria-label="Oracle source progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-emerald-400 transition-[width] duration-500" style={{ width: `${percent}%` }} />
        </div>

        {feed.sources.length === 0 ? (
          <div className="rounded-md border border-slate-800 bg-slate-900/80 p-3 text-xs text-slate-400">
            {loading
              ? "Connecting to the source registry…"
              : "The JSON response did not include a source manifest."}
          </div>
        ) : (
          <div className="max-h-[430px] space-y-4 overflow-y-auto pr-1">
            {groups.map((group) => {
              const rows = feed.sources.filter((source) => source.group === group);
              return (
                <section key={group}>
                  <h4 className="mb-2 flex items-center justify-between font-mono text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    <span>{group}</span><span>{rows.length} sources</span>
                  </h4>
                  <ul className="grid gap-2 sm:grid-cols-2">
                    {rows.map((source) => (
                      <li key={source.id} className="min-w-0 rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <span className="min-w-0 truncate text-xs font-semibold text-slate-100" title={source.name}>{source.name}</span>
                          <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide ${liveOracleStatusClass(source.status)}`}>
                            {LIVE_ORACLE_STATUS_LABEL[source.status]}
                          </span>
                        </div>
                        <p className="mt-1 line-clamp-2 text-[10px] leading-4 text-slate-500" title={source.message}>{source.message}</p>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </div>
        )}

        <div className="mt-4 rounded-lg border border-slate-800 bg-[#0b1019] p-3" aria-live="polite">
          <div className="mb-2 flex items-center justify-between font-mono text-[10px] font-bold uppercase tracking-wider text-slate-400">
            <span>Live source log</span><span>{feed.logs.length} events</span>
          </div>
          {feed.logs.length === 0 ? (
            <p className="text-[10px] text-slate-600">Waiting for source activity…</p>
          ) : (
            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {feed.logs.slice(-12).reverse().map((entry) => (
                <li key={entry.id} className="flex gap-2 text-[10px] leading-4">
                  <time className="shrink-0 text-slate-600">{new Date(entry.time).toLocaleTimeString()}</time>
                  <span className="shrink-0 text-amber-200">{entry.source}</span>
                  <span className="shrink-0 text-slate-500">{LIVE_ORACLE_STATUS_LABEL[entry.status]}</span>
                  <span className="min-w-0 truncate text-slate-400" title={entry.detail}>{entry.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </details>
  );
}

async function consumeMatchEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string, payload: unknown) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let complete = false;
  const dispatch = (block: string): void => {
    const lines = block.split(/\r\n|\r|\n/);
    const eventName = lines.find((line) => line.startsWith("event:"))?.slice(6).trim() ?? "message";
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return;

    let payload: unknown;
    try {
      payload = JSON.parse(data) as unknown;
    } catch {
      throw new Error(`The Oracle ${eventName} event contained invalid JSON.`);
    }
    onEvent(eventName, payload);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let boundary: RegExpMatchArray | null;
      while ((boundary = /\r\n\r\n|\n\n|\r\r/.exec(buffer)) !== null) {
        const index = boundary.index ?? 0;
        dispatch(buffer.slice(0, index));
        buffer = buffer.slice(index + boundary[0].length);
      }
      if (done) break;
    }
    if (buffer.trim()) dispatch(buffer);
    complete = true;
  } finally {
    if (!complete) {
      try {
        await reader.cancel();
      } catch {
        // The fetch abort or parse failure may already have cancelled the stream.
      }
    }
    reader.releaseLock();
  }
}

function feedStatusFromUnknown(status: unknown): LiveOracleSourceStatus {
  return status === "pending" || status === "fetching" || status === "succeeded" || status === "no-data" ||
    status === "failed" || status === "timeout" || status === "skipped" || status === "credential-unavailable" ||
    status === "requires-scraping-infrastructure" || status === "integration-unavailable" || status === "not-attempted"
    ? status
    : "failed";
}

export function MatchDetail({ fixture, onClose }: { fixture: FixtureLite; onClose: () => void }) {
  // Selected ranking mode — A = Classic 11-factor, B = 12-Factor, C = Hybrid, D = Consensus.
  // The default is deterministic for SSR/first paint; localStorage is read only
  // after mount so it can never change the hydrating markup.
  const [selectedMode, setSelectedMode] = useState<RankingMode>("B");
  const [modeHydrated, setModeHydrated] = useState(false);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem("rankingMode");
      if (stored === "A" || stored === "B" || stored === "C" || stored === "D") {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setSelectedMode(stored as RankingMode);
      }
    } catch {
      // Ignore blocked or unavailable storage.
    }
    setModeHydrated(true);
  }, []);

  useEffect(() => {
    if (!modeHydrated) return;
    try {
      window.localStorage.setItem("rankingMode", selectedMode);
    } catch {
      // Ignore blocked or unavailable storage.
    }
  }, [selectedMode, modeHydrated]);

  // The cache holds the FULL `?ranking=all` response per eventId (30-min TTL).
  // Cache reads (which use Date.now()) happen in the mount effect, never in a
  // render-time lazy initializer. Once hydrated, the four pill chips switch
  // between modes INSTANTLY without any network call.
  const [cached, setCached] = useState<CachedRankings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [dataSource, setDataSource] = useState<"cache" | "api">("api");
  const [oracleFeed, setOracleFeed] = useState<LiveOracleFeedState | null>(null);
  const requestController = useRef<AbortController | null>(null);

  const [familyFilter, setFamilyFilter] = useState("ALL");
  const [showJson, setShowJson] = useState(false);
  /**
   * Chip-only view for the Consecutive Goals markets: when active, the Top-10
   * section is replaced by the 3 Consecutive Goals markets (scores, hit rates
   * and explanations). These markets are scored by the engine exactly like all
   * others but are excluded from normal and evidence-backed Rank-Only arrays —
   * this chip is their dedicated access point. Legacy unrestricted registry
   * fallback may still expose one diagnostically with its flags preserved.
   */
  const [consecutiveView, setConsecutiveView] = useState(false);

  /**
   * Load (or re-load) the rankings payload for the current fixture. Uses the
   * in-memory cache if it is fresh; otherwise issues a single `?ranking=all`
   * request and stores the result.
   */
  const loadRankings = useCallback((fx: FixtureLite, forceRefresh = false) => {
    const existing = forceRefresh ? null : getCachedRankings(fx.id);
    if (existing) {
      requestController.current?.abort();
      setOracleFeed(null);
      console.log("[DIAGNOSTIC] MatchDetail rankings cache hit", {
        eventId: fx.id,
        cacheAgeMs: Date.now() - existing.timestamp,
      });
      setCached(existing);
      setLoading(false);
      setError(null);
      setDataSource("cache");
      return;
    }

    console.log("[DIAGNOSTIC] MatchDetail rankings cache miss; preparing request", {
      eventId: fx.id,
      leagueSlug: fx.leagueSlug,
      forceRefresh,
    });
    setLoading(true);
    setError(null);
    const requestStartedAt = Date.now();
    console.log("[DIAGNOSTIC] MatchDetail request sent", {
      eventId: fx.id,
      leagueSlug: fx.leagueSlug,
      endpoint: "/api/match?ranking=all",
      method: "POST",
    });
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    let nextLogId = 0;
    let finalPayload: MatchAllRankingsResponse | null = null;
    let streamError: string | null = null;

    const appendLog = (source: string, status: LiveOracleSourceStatus, detail: string) => {
      setOracleFeed((current) => current ? {
        ...current,
        elapsedMs: Date.now() - requestStartedAt,
        logs: [...current.logs, {
          id: ++nextLogId,
          time: new Date().toISOString(),
          source,
          status,
          detail,
        }].slice(-80),
      } : current);
    };
    const updateSource = (
      sourceName: string,
      status: LiveOracleSourceStatus,
      detail: string,
      catalogId?: string,
    ) => {
      setOracleFeed((current) => current ? {
        ...current,
        elapsedMs: Date.now() - requestStartedAt,
        sources: current.sources.map((source) =>
          (catalogId && source.id === catalogId) ||
          source.id === sourceName ||
          source.name === sourceName ||
          source.sourceNames?.includes(sourceName)
            ? { ...source, status, message: detail }
            : source,
        ),
      } : current);
      appendLog(sourceName || catalogId || "Oracle", status, detail);
    };
    const handleOracleEvent = (candidate: unknown) => {
      if (controller.signal.aborted || typeof candidate !== "object" || candidate === null) return;
      const event = candidate as Record<string, unknown>;
      const type = typeof event.type === "string" ? event.type : "unknown";
      const sourceName = typeof event.source_name === "string" ? event.source_name : "Oracle";
      const fields = Array.isArray(event.fields) ? event.fields.filter((field): field is string => typeof field === "string") : [];
      if (type === "source-catalog-status") {
        const status = feedStatusFromUnknown(event.status);
        updateSource(sourceName, status, String(event.message ?? status), String(event.catalog_id ?? ""));
      } else if (type === "source-started") {
        updateSource(sourceName, "fetching", fields.length ? `Fetching ${fields.join(", ")}.` : "Provider request started.");
      } else if (type === "source-succeeded") {
        const points = typeof event.data_points === "number" ? event.data_points : 0;
        updateSource(sourceName, "succeeded", `${points} validated observation(s) accepted for ${fields.join(", ") || "this fixture"}.`);
      } else if (type === "source-failed") {
        const reason = String(event.reason ?? "provider error");
        updateSource(sourceName, reason === "timeout" ? "timeout" : "failed", `Provider failed: ${reason}.`);
      } else if (type === "source-skipped") {
        const reason = String(event.reason ?? "not eligible");
        updateSource(sourceName, reason === "credential-unavailable" ? "credential-unavailable" : "skipped", `Skipped: ${reason}.`);
      } else if (type === "wave-started") {
        const waveNumber = typeof event.wave_number === "number" ? event.wave_number : "?";
        const waveSources = Array.isArray(event.sources)
          ? event.sources.flatMap((entry) =>
              typeof entry === "object" && entry !== null && typeof (entry as Record<string, unknown>).source_name === "string"
                ? [(entry as Record<string, unknown>).source_name as string]
                : [],
            )
          : [];
        setOracleFeed((current) => current ? {
          ...current,
          phase: `Oracle source wave ${waveNumber}`,
          elapsedMs: Date.now() - requestStartedAt,
        } : current);
        appendLog("Oracle scheduler", "fetching", `Wave ${waveNumber} started for ${waveSources.join(", ") || "eligible sources"}.`);
      } else if (type === "fallback-triggered") {
        const fallback = typeof event.fallback_source_name === "string" ? event.fallback_source_name : "fallback source";
        const triggerSources = Array.isArray(event.trigger_sources)
          ? event.trigger_sources.filter((name): name is string => typeof name === "string")
          : [];
        appendLog(
          "Oracle scheduler",
          "fetching",
          `HTTP ${String(event.http_status ?? "error")} triggered ${fallback} for ${fields.join(", ") || "remaining fields"}${triggerSources.length ? ` after ${triggerSources.join(", ")}` : ""}.`,
        );
      } else if (type === "circuit-opened") {
        appendLog(sourceName, "skipped", `Circuit opened after ${String(event.consecutive_failures ?? "repeated")} failure(s); cooling down.`);
      } else if (type === "field-failed") {
        appendLog(sourceName, event.reason === "timeout" ? "timeout" : "failed", `${String(event.field ?? "field")}: ${String(event.reason ?? "provider error")}.`);
      } else if (type === "initial-result") {
        appendLog("Oracle stats", "succeeded", "Initial canonical stats snapshot published.");
      } else if (type === "version-published") {
        appendLog("Oracle stats", "succeeded", "Final canonical stats snapshot published.");
      }
    };
    const handleContextEvent = (candidate: unknown) => {
      if (controller.signal.aborted || typeof candidate !== "object" || candidate === null) return;
      const event = candidate as Record<string, unknown>;
      const sourceName = typeof event.source_name === "string" ? event.source_name : "Context source";
      if (event.type === "source-started") {
        updateSource(sourceName, "fetching", "Public context adapter request started.");
      } else if (event.type === "source-result") {
        const status = feedStatusFromUnknown(event.status);
        updateSource(sourceName, status, String(event.detail ?? status));
      }
    };
    const handleProgress = (candidate: unknown) => {
      if (controller.signal.aborted || typeof candidate !== "object" || candidate === null) return;
      const event = candidate as Record<string, unknown>;
      if (event.type === "phase") {
        const phase = `${String(event.phase ?? "Oracle")}: ${String(event.status ?? "working")}`;
        setOracleFeed((current) => current ? { ...current, phase, elapsedMs: Date.now() - requestStartedAt } : current);
      } else if (event.type === "oracle-source-event") {
        handleOracleEvent(event.sourceEvent);
      } else if (event.type === "source-event") {
        handleContextEvent(event.sourceEvent);
      } else if (event.type === "source-result") {
        const sourceName = typeof event.source_name === "string" ? event.source_name : "Match source";
        const status = feedStatusFromUnknown(event.status);
        updateSource(sourceName, status, String(event.detail ?? status));
      }
    };
    const finishFeed = (phase: string, status: LiveOracleSourceStatus) => {
      setOracleFeed((current) => current ? {
        ...current,
        phase,
        elapsedMs: Date.now() - requestStartedAt,
        sources: current.sources.map((source) => source.status === "pending" || source.status === "fetching"
          ? {
              ...source,
              status: status === "failed" ? "failed" : "not-attempted",
              message: status === "failed"
                ? "The stream ended before this source reported a result."
                : "No provider attempt was recorded for this fixture/request.",
            }
          : source),
      } : current);
    };
    const applyRankings = (candidate: MatchAllRankingsResponse & { error?: string }): void => {
      const d = candidate;
      console.log("[DIAGNOSTIC] MatchDetail response body parsed", {
        eventId: fx.id,
        hasRankings: Boolean(d.rankings),
        rankingModes: Object.keys(d.rankings ?? {}),
        error: d.error ?? null,
        durationMs: Date.now() - requestStartedAt,
      });
      const receivedModes = MATCH_DETAIL_RANKING_MODES.filter((mode) => Boolean(d.rankings?.[mode]));
      const partial = d.partial ?? d.lifecycle?.deadline_expired ?? false;
      if (d.error || !d.rankings || (receivedModes.length === 0 && !partial)) {
        console.error("[DIAGNOSTIC] MatchDetail API payload rejected", {
          eventId: fx.id,
          error: d.error ?? "Oracle returned no rankings.",
          hasRankings: Boolean(d.rankings),
          receivedModes,
          partial,
        });
        setError(d.error ?? "Oracle returned no rankings.");
        setLoading(false);
        return;
      }
      const entry: CachedRankings = {
        fixture: d.fixture ?? fx,
        summary: d.summary ?? null,
        bookOdds: d.bookOdds ?? null,
        multiBookOdds: d.multiBookOdds ?? [],
        rankings: d.rankings,
        lifecycle: d.lifecycle,
        partial,
        timestamp: Date.now(),
      };
      if (!partial) setCachedRankings(entry);
      setCached(entry);
      setDataSource("api");
      setLoading(false);
      console.log("[DIAGNOSTIC] MatchDetail rankings loaded and cached", {
        eventId: fx.id,
        rankingModes: Object.keys(d.rankings),
        durationMs: Date.now() - requestStartedAt,
      });
    };

    setOracleFeed({
      sources: [],
      logs: [],
      phase: "Connecting to source registry",
      elapsedMs: 0,
      budgetMs: 300_000,
      perSourceTimeoutMs: 60_000,
    });
    void (async () => {
      try {
        const response = await fetch(`/api/match?ranking=all`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({ fixture: fx }),
          signal: controller.signal,
        });
        console.log("[DIAGNOSTIC] MatchDetail HTTP response received", {
          eventId: fx.id,
          status: response.status,
          ok: response.ok,
          durationMs: Date.now() - requestStartedAt,
        });
        const contentType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
        if (contentType.includes("text/event-stream") && response.body && typeof response.body.getReader === "function") {
          await consumeMatchEventStream(response.body, (eventName, payload) => {
            if (controller.signal.aborted) return;
            if (eventName === "manifest" && typeof payload === "object" && payload !== null) {
              const manifest = payload as Record<string, unknown>;
              const sources = Array.isArray(manifest.sources) ? manifest.sources.flatMap((entry): LiveOracleSource[] => {
                if (typeof entry !== "object" || entry === null) return [];
                const source = entry as Record<string, unknown>;
                if (typeof source.id !== "string" || typeof source.name !== "string") return [];
                return [{
                  id: source.id,
                  name: source.name,
                  group: String(source.group ?? "Other"),
                  integration: String(source.integration ?? "unknown"),
                  status: feedStatusFromUnknown(source.status),
                  message: String(source.message ?? "Registered."),
                  ...(Array.isArray(source.sourceNames)
                    ? { sourceNames: source.sourceNames.filter((name): name is string => typeof name === "string") }
                    : {}),
                }];
              }) : [];
              setOracleFeed({
                sources,
                logs: [],
                phase: "Source walk started",
                elapsedMs: Date.now() - requestStartedAt,
                budgetMs: typeof manifest.budget_ms === "number" ? manifest.budget_ms : 300_000,
                perSourceTimeoutMs: typeof manifest.per_source_timeout_ms === "number" ? manifest.per_source_timeout_ms : 60_000,
              });
              appendLog("Source registry", "succeeded", `Loaded ${sources.length} registered sources.`);
            } else if (eventName === "progress") {
              handleProgress(payload);
            } else if (eventName === "rankings") {
              finalPayload = payload as MatchAllRankingsResponse;
              appendLog("Rankings", "succeeded", "Final ranking payload received.");
            } else if (eventName === "complete") {
              finishFeed("Rankings ready", "not-attempted");
              appendLog("Match route", "succeeded", "Source walk finished; transitioning to final rankings.");
            } else if (eventName === "error") {
              const data = typeof payload === "object" && payload !== null ? payload as Record<string, unknown> : {};
              streamError = typeof data.error === "string" ? data.error : "Oracle stream failed.";
              finishFeed("Stream failed", "failed");
              appendLog("Match route", "failed", streamError);
            }
          });
          if (streamError) throw new Error(streamError);
          if (!finalPayload) throw new Error("Oracle stream ended without a final rankings event.");
          applyRankings(finalPayload as MatchAllRankingsResponse & { error?: string });
        } else {
          const d = await response.json() as MatchAllRankingsResponse & { error?: string };
          if (!response.ok) throw new Error(d.error ?? `Oracle returned HTTP ${response.status}.`);
          finalPayload = d;
          finishFeed("Rankings ready (JSON fallback)", "not-attempted");
          applyRankings(d);
        }
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        console.error("[DIAGNOSTIC] MatchDetail request or streaming parse failed", {
          eventId: fx.id,
          durationMs: Date.now() - requestStartedAt,
          error,
        });
        const message = error instanceof Error ? error.message : "Failed to reach Oracle.";
        finishFeed("Stream failed", "failed");
        setError(message || "Failed to reach oracle.");
        setLoading(false);
      } finally {
        if (requestController.current === controller) requestController.current = null;
      }
    })();
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadRankings(fixture);
    return () => requestController.current?.abort();
  }, [fixture, loadRankings]);

  const hasOracleFeed = oracleFeed !== null;
  useEffect(() => {
    if (!loading || !hasOracleFeed) return;
    const timer = setInterval(() => {
      setOracleFeed((current) => current
        ? { ...current, elapsedMs: Math.min(current.budgetMs, current.elapsedMs + 1_000) }
        : current,
      );
    }, 1_000);
    return () => clearInterval(timer);
  }, [loading, hasOracleFeed]);

  // Derived view for the currently-selected ranking mode — purely client-side.
  const activePayload: RankingPayload | null = cached?.rankings[selectedMode] ?? null;
  const selectedModeLifecycle = cached?.lifecycle?.fields.ranking_modes[selectedMode];
  const result = activePayload?.prediction ?? null;
  // Keep the display Top-1 populated from the ranked list if an older or
  // partial response omitted the dedicated top1 array.
  const primaryTopPick = result?.top1[0];
  const topPick = isRenderableTopPick(primaryTopPick)
    ? primaryTopPick
    : result?.top10.find(isRenderableTopPick) ?? null;
  const serverAdvancedMetrics = result?.qualification?.advancedMetrics;
  const deepStatEvidence = result
    ? serverAdvancedMetrics
      ? serverAdvancedMetrics.metrics
          .filter(({ status }) => status === "observed")
          .map(({ metric, sources }) => ({
            metric: metric === "team_xG" ? "xG" as const
              : metric === "team_xGA" ? "xGA" as const
                : "shots on target" as const,
            sources,
          }))
      : deepStatQualificationEvidence(result)
    : [];
  const deepStatEvidenceSummary = serverAdvancedMetrics?.reason ?? formatDeepStatQualification(deepStatEvidence);
  const deepStatThresholdMet = serverAdvancedMetrics?.qualifies ??
    deepStatEvidence.length >= REQUIRED_ADVANCED_METRIC_COUNT;
  // Qualification is server-enforced. Cached/legacy payloads without explicit
  // prediction and pick statuses remain Rank-Only; the client never promotes a
  // pick by re-evaluating evidence locally.
  const bettingQualifiedTopPick = Boolean(
    result && topPick && topPick === primaryTopPick &&
    result.qualification?.status === "betting-qualified" &&
    topPick.qualification?.status === "betting-qualified",
  );
  const rankOnlyTopPick = Boolean(result && topPick && !bettingQualifiedTopPick);
  const deepStatGateMessage = `Deep-stat gate: ${deepStatEvidenceSummary}.`;
  const rankOnlyReason = topPick?.qualification?.reason ?? (result?.noUsableEvidence
    ? `No usable evidence remains across the generated registry; no ranking was fabricated. ${deepStatGateMessage}`
    : result?.rankOnlyRanking
      ? `Normal market-quality gates rejected all conventional picks; this is an evidence-backed rank-only ranking. ${deepStatGateMessage}`
      : result?.registryFallback
        ? `Registry fallback status is visible for diagnosis only. ${deepStatGateMessage}`
        : result?.match.fallbackMode
          ? `The engine marked this match as fallback/low-confidence evidence. ${deepStatGateMessage}`
          : result?.top10Criteria?.dataQuality !== "Real"
            ? `The general stats-coverage gate is not Real. ${deepStatGateMessage}`
            : !deepStatThresholdMet
              ? `Deep-stat threshold not met. ${deepStatGateMessage}`
              : topPick === primaryTopPick
                ? `The server did not mark this primary Top-1 as betting-qualified. ${deepStatGateMessage}`
                : `No betting-qualified primary Top-1 was supplied; this ranked market is visible for ranking only. ${deepStatGateMessage}`);
  const qualificationTitle = bettingQualifiedTopPick
    ? `Primary selector pick; Constitution deep-stat threshold met. ${deepStatEvidenceSummary}.`
    : `Rank-only / low-confidence display. ${rankOnlyReason}`;
  const summary = cached?.summary ?? null;
  const valueBets = activePayload?.valueBets ?? [];
  const availableValueBets = valueBets.filter((valueBet) =>
    isFiniteNumber(valueBet?.valueEdge) && valueBet.valueEdge > 0,
  );
  const boxscore = activePayload?.boxscore ?? null;
  const verification = getVerificationSummary(result);

  const families = useMemo(() => (result ? Object.keys(result.familyCounts).sort() : []), [result]);
  const registry: Market[] = useMemo(() => {
    if (!result) return [];
    const list = familyFilter === "ALL" ? result.markets : result.markets.filter((m) => m.family === familyFilter);
    return [...list].sort((a, b) => b.hitRate - a.hitRate);
  }, [result, familyFilter]);

  /** The 3 Consecutive Goals chip markets, normally excluded from ranking. */
  const consecutiveMarkets: Market[] = useMemo(() => {
    if (!result) return [];
    return result.markets.filter((m) => m.family === "Consecutive Goals");
  }, [result]);

  const scrollToSection = (id: string) => {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-[#0F1117] ">
      <div className="mx-auto my-6 max-w-6xl px-4">
        {/* Modal Top Bar */}
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse" />
            <h2 className="font-mono text-sm font-bold text-amber-300">ĞIGI GIVØ · DEEP STATISTICAL ORACLE</h2>
          </div>
          <button
            onClick={onClose}
            className={`${OUTLINE_NEUTRAL} px-4 py-1.5 text-sm`}
          >
            ✕ Close
          </button>
        </div>

        {/* Four ranking-mode pill chips (always visible, instant switching) */}
        <div
          className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-slate-800 bg-slate-900/60 p-2"
          title="Choose ranking system"
        >
          <span className="hidden sm:inline-block font-mono text-[10px] uppercase tracking-wider text-slate-500 px-2">
            Choose ranking system
          </span>
          <RankingChip
            mode="A"
            label="Classic A"
            description="Classic 11-factor calibration"
            active={selectedMode === 'A'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="B"
            label="12-Factor B"
            description="Balanced 12-factor"
            active={selectedMode === 'B'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="C"
            label="Hybrid C"
            description="Hybrid (A + B averaged)"
            active={selectedMode === 'C'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="D"
            label="Consensus D"
            description="Consensus — strongest agreement across all systems"
            active={selectedMode === 'D'}
            onSelect={setSelectedMode}
          />
          <button
            type="button"
            onClick={() => loadRankings(fixture, true)}
            title="Force a fresh ?ranking=all request and update the cache"
            className={`${IX_BASE} w-full sm:w-auto sm:ml-auto inline-flex items-center justify-center gap-1 rounded-full border border-slate-600 bg-slate-800 px-3 py-2 text-[11px] font-bold uppercase tracking-wider text-slate-200 hover:bg-slate-700`}
          >
            🔄 Refresh All
          </button>
        </div>

        {/* Match Score & Teams Header */}
        <div className="mb-4 rounded-lg bg-slate-900 p-4">
          <div className="mb-2 text-center text-xs text-slate-400 font-mono">
            {fixture.leagueName} · {formatUtcDateTime(fixture.date)}
          </div>
          <div className="flex items-center justify-center gap-3 sm:gap-6">
            <div className="flex flex-1 min-w-0 items-center justify-end gap-3">
              <span className="truncate text-right text-base sm:text-lg font-bold text-slate-100">{fixture.home.name}</span>
              <TeamBadge logo={fixture.home.logo} name={fixture.home.name} size={48} />
            </div>
            <div className="text-center min-w-[80px] sm:min-w-[100px]">
              <div className="font-mono text-2xl sm:text-3xl font-extrabold text-amber-300">
                {fixture.state === "pre" ? "VS" : `${fixture.home.score ?? 0} - ${fixture.away.score ?? 0}`}
              </div>
              <div className="text-[11px] font-mono text-emerald-400 mt-1">{fixture.statusDetail}</div>
            </div>
            <div className="flex flex-1 min-w-0 items-center gap-3">
              <TeamBadge logo={fixture.away.logo} name={fixture.away.name} size={48} />
              <span className="truncate text-base sm:text-lg font-bold text-slate-100">{fixture.away.name}</span>
            </div>
          </div>
          {fixture.venue ? (
            <div className="mt-3 text-center text-xs text-slate-400">{fixture.venue}</div>
          ) : null}

          {/* SECTION JUMP NAVIGATION CHIPS */}
          {result ? (
            <div className="mt-4 flex flex-wrap items-center gap-1.5 pt-3 border-t border-slate-700 text-xs font-mono">
              <span className="text-amber-300 font-bold mr-1">JUMP TO:</span>
              {[
                { id: "sec-deep-stats", label: "Deep Stats" },
                { id: "sec-top-pick", label: "Top Pick" },
                { id: "sec-top-10", label: "Top 10 Picks" },
                { id: "sec-safe-modes", label: "Safe Modes" },
                { id: "sec-lineups", label: "Lineups & H2H" },
                { id: "sec-registry", label: `Full Registry (${formatFixed(result.totalMarkets, 0)})` },
              ].map((s) => (
                <button
                  key={s.id}
                  onClick={() => scrollToSection(s.id)}
                  className={`${CHIP} ${CHIP_OFF} px-3 py-1 text-xs font-medium hover:text-amber-200`}
                >
                  {s.label}
                </button>
              ))}
              {/* Dedicated chip for Consecutive Goals markets — excluded from
                  normal and evidence-backed Rank-Only Top-10 output. */}
              <button
                onClick={() => {
                  setConsecutiveView((v) => !v);
                  scrollToSection("sec-top-10");
                }}
                title="Consecutive Goals markets (3 in a row without opponent scoring)"
                aria-pressed={consecutiveView}
                className={`${CHIP} px-3 py-1 text-xs font-medium ${
                  consecutiveView
                    ? "border-l-purple-400 bg-purple-600 font-bold text-white hover:bg-purple-500"
                    : CHIP_OFF
                }`}
              >
                🎯 Consecutive Goals
              </button>
              {fixture.state === "pre" && (
                <button
                  onClick={() => scrollToSection("sec-value")}
                  className={`${CHIP} ${CHIP_ON_EMERALD} px-3 py-1 text-xs`}
                >
                  Value Bets
                </button>
              )}
              {fixture.state === "in" && (
                <button
                  onClick={() => scrollToSection("sec-live-centre")}
                  className={`${CHIP} ${CHIP_ON_ROSE} animate-pulse px-3 py-1 text-xs`}
                >
                  Live Match Centre
                </button>
              )}
              {(fixture.state === "post" || (fixture.home.score !== null && fixture.away.score !== null && fixture.state !== "pre")) && (
                <button
                  onClick={() => scrollToSection("sec-verified")}
                  className={`${CHIP} ${CHIP_ON_EMERALD} animate-pulse px-3 py-1 text-xs`}
                >
                  Post-Match Verification
                </button>
              )}
            </div>
          ) : null}
        </div>

        {oracleFeed ? <LiveOracleFeed feed={oracleFeed} loading={loading} /> : null}

        {!loading && cached?.partial ? (
          <RouteLifecyclePanel lifecycle={cached.lifecycle} />
        ) : null}

        {loading ? (
          <div className="rounded-lg bg-slate-900 p-10 text-center text-slate-200">
            <div className="mb-3 animate-pulse font-mono text-lg text-amber-300">
              Running Deep Statistical Analysis…
            </div>
            <div className="text-xs text-slate-400 font-mono">
              Fetching xG · Cross-matching GF/GA Form · De-vigging Bookmaker Odds · Calculating Markets via Poisson &amp; Negative Binomial
            </div>
          </div>
        ) : error ? (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-6 text-rose-300">{error}</div>
        ) : result ? (
          <div className="space-y-6">
            {/* POST MATCH VERIFICATION ACCURACY BANNER */}
            {verification ? (
              <div className="rounded-xl border border-emerald-500/40 bg-gradient-to-r from-emerald-950/60 via-slate-900 to-emerald-950/60 p-5 shadow-2xl">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-lg font-extrabold text-emerald-300 font-mono">
                      POST-MATCH ORACLE VERIFICATION: {verification.hitCount}/{verification.evaluatedCount} HIT ({formatStat(verification.accuracy, 0)}% ACCURACY)
                    </h3>
                    <p className="text-xs text-slate-300 mt-1 font-mono">
                      Final Score: {fixture.home.name} {fixture.home.score} - {fixture.away.score} {fixture.away.name}. Evaluated against Bayesian Top 10 Picks.
                    </p>
                  </div>
                  <div className="rounded-lg bg-emerald-500/20 border border-emerald-500/40 px-4 py-2 font-mono text-center">
                    <div className="text-2xl font-extrabold text-emerald-300">
                      {verification.hitCount}/{verification.evaluatedCount}
                    </div>
                    <div className="text-[10px] text-emerald-200 font-bold uppercase">SUCCESS SCORE</div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* DEEP STATISTICS DASHBOARD */}
            {result.deepStats ? (
              <Section
                id="sec-deep-stats"
                title="DEEP STATISTICAL VECTOR"
                subtitle="Raw per-90 metrics & de-vigged bookmaker probabilities used to generate market hit-rates"
              >
                <DeepStatsDashboard
                  stats={result.deepStats}
                  fieldSources={result.fieldSources}
                  statsFieldLifecycle={result.statsFieldLifecycle}
                  homeName={fixture.home.name}
                  awayName={fixture.away.name}
                />
              </Section>
            ) : null}

            {result.statsFieldLifecycle !== undefined ? (
              <OracleFieldLifecyclePanel fields={result.statsFieldLifecycle} />
            ) : null}

            {/* MATCH INTELLIGENCE CONTEXT */}
            {result.deepStats?.matchContext ? (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="rounded-lg border border-slate-700 p-3">
                  <div className="text-xs font-bold text-amber-300 font-mono mb-2">TACTICAL ANALYSIS</div>
                  <p className="text-sm text-slate-200 leading-relaxed">{result.deepStats.matchContext.tactics}</p>
                </div>
                <div className="rounded-lg border border-slate-700 p-3">
                  <div className="text-xs font-bold text-cyan-300 font-mono mb-2">MATCH IMPORTANCE</div>
                  <p className="text-sm text-slate-200 leading-relaxed">{result.deepStats.matchContext.importance}</p>
                </div>
                <div className="rounded-lg border border-slate-700 p-3">
                  <div className="text-xs font-bold text-emerald-300 font-mono mb-2">PLAYER vs PLAYER FORM</div>
                  <p className="text-sm text-slate-200 leading-relaxed">{result.deepStats.matchContext.playerMatchups}</p>
                </div>
                <div className="rounded-lg border border-slate-700 p-3">
                  <div className="text-xs font-bold text-rose-300 font-mono mb-2">ZERO BIAS GUARANTEE</div>
                  <p className="text-sm text-slate-200 leading-relaxed">{result.deepStats.matchContext.biasStatement}</p>
                </div>
              </div>
            ) : null}

            {/* LIVE MATCH CENTRE */}
            {(fixture.state === "in" || fixture.state === "post") && (
              <LiveMatchCentre leagueSlug={fixture.leagueSlug} eventId={fixture.id} isLive={fixture.state === "in"} />
            )}

            {/* Odds and form panels */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <Section title="Live Bookmaker Feed" subtitle={summary?.odds?.provider ?? "Statistical Model"}>
                {summary?.odds ? (
                  <OddsView odds={summary.odds} home={fixture.home.abbrev} away={fixture.away.abbrev} />
                ) : fixture.odds ? (
                  <OddsView odds={fixture.odds} home={fixture.home.abbrev} away={fixture.away.abbrev} />
                ) : (
                  <p className="text-sm text-slate-500">Pure statistical model mode active.</p>
                )}
              </Section>
              <FormPanel title={fixture.home.name} form={summary?.homeForm ?? null} />
              <FormPanel title={fixture.away.name} form={summary?.awayForm ?? null} />
            </div>

            {/* Top Pick */}
            {topPick ? (
              <Section
                id="sec-top-pick"
                title={rankOnlyTopPick ? "RANKED MARKET — VERIFY STATUS" : "BETTING-QUALIFIED TOP PICK"}
                subtitle={`Data Completeness ${formatFixed(result.match.dataCompletenessScore, 0)}% · ${formatFixed(result.qualifiedMarkets, 0)}/${formatFixed(result.totalMarkets, 0)} Markets Scanned`}
              >
                <div className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-5 shadow-inner">
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <PickQualificationBadge qualified={bettingQualifiedTopPick} title={qualificationTitle} />
                    {rankOnlyTopPick ? (
                      <p role="status" className="text-xs text-amber-200">
                        {rankOnlyReason} Not betting approval.
                        {topPick.verifiable === false ? " The market is not verifiable from the available result feed." : ""}
                        {topPick.rejected ? ` Rejected: ${topPick.rejectReason ?? "insufficient evidence"}.` : ""}
                      </p>
                    ) : (
                      <p role="status" className="text-xs text-emerald-200">
                        {deepStatEvidenceSummary}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <GradeBadge grade={topPick.grade} />
                    <span className="text-xl font-bold text-amber-200">{topPick.name}</span>
                    <span className="rounded bg-emerald-500/20 px-2.5 py-1 text-xs font-bold text-emerald-300 border border-emerald-500/30">
                      {topPick.selection}
                    </span>
                  </div>
                  <div className="mt-3">
                    <ConfidenceBar value={topPick.hitRate} lower={topPick.ciLower} upper={topPick.ciUpper} />
                  </div>
                  <div className="mt-3 text-sm text-slate-300 flex flex-wrap gap-4 font-mono">
                    <span>Fair Odds (Worst Case): <strong className="text-amber-300">{formatFixed(topPick.fairOddsWorst, 2)}</strong></span>
                    <span>MQS: <strong className="text-slate-100">{formatFixed(topPick.mqs, 1)}/10</strong></span>
                    <span>Disagreement Index: <strong className="text-slate-100">{formatPercentPoints(topPick.disagreementIndex)}</strong></span>
                  </div>
                </div>
              </Section>
            ) : (
              <div role="status" className="rounded-lg border border-slate-700 bg-slate-900 p-4 text-sm text-slate-400">
                Insufficient Data — no eligible top pick is available for this match.
              </div>
            )}

            {/* Lambda Vector */}
            <Section title="CONDITIONAL λ VALUES (EXPECTED EVENT RATES)" subtitle="Only evidence-backed rates are published; unavailable inputs stay null.">
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4 font-mono">
                {Object.entries(result.lambdas).map(([k, v]) => {
                  const status = result.lambdaStatuses?.[k];
                  const hasValue = typeof v === "number" && Number.isFinite(v);
                  return (
                    <div key={k} title={status?.reason} className="rounded-md border border-slate-700 px-3 py-2">
                      <div className="text-[11px] text-slate-400">{k}</div>
                      <div className={`text-base font-bold ${hasValue ? "text-amber-300" : "text-slate-500"}`}>
                        {hasValue ? v : "Insufficient Data"}
                      </div>
                      {status ? (
                        <div className={`mt-1 text-[10px] uppercase tracking-wide ${
                          status.status === "observed" ? "text-emerald-300" :
                          status.status === "form-derived" ? "text-sky-300" : "text-rose-300"
                        }`}>
                          {status.status.replace("_", " ")}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </Section>

            {result.omittedMarketFamilies?.length ? (
              <Section
                title="UNAVAILABLE MARKET FAMILIES"
                subtitle="Markets are omitted when their required real-data lambdas are unavailable."
              >
                <ul className="space-y-2">
                  {result.omittedMarketFamilies.map((omission, index) => (
                    <li
                      key={`${omission.family}-${omission.marketGroup ?? ""}-${index}`}
                      className="rounded-md border border-slate-700 bg-slate-800/60 px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-slate-200">
                        <span>{omission.family}</span>
                        {omission.marketGroup ? <span className="text-slate-400">· {omission.marketGroup}</span> : null}
                        <span className="rounded bg-rose-500/10 px-1.5 py-0.5 text-[10px] uppercase text-rose-300">
                          {omission.status.replace("_", " ")}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-400">{omission.reason}</p>
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}

            {/* Ranking debug panel — always visible so modes can be compared without switching */}
            <RankingDebugPanel
              selectedMode={selectedMode}
              result={result}
              cached={cached}
              dataSource={dataSource}
            />

            {/* Top 10 — or the dedicated Consecutive Goals chip view */}
            <Section
              id="sec-top-10"
              title={consecutiveView ? "🎯 CONSECUTIVE GOALS MARKETS" : "TOP 10 HIGHEST HIT RATE MARKETS"}
              subtitle={
                consecutiveView
                  ? "3 goals in a row without opponent scoring in between — excluded from normal and evidence-backed Rank-Only arrays"
                  : "Every pick contains rationale: Why Qualified · Why Selected · Why Outcome is Possible"
              }
            >
              {!consecutiveView ? (
                <Top10PredictionBanner result={result} fixture={fixture} />
              ) : null}
              <MarketTable
                markets={consecutiveView ? consecutiveMarkets : result.top10}
                showDeepExplanation={true}
                renderPickFooter={(m) => {
                  const isPrimaryPick = m.id === topPick?.id;
                  const pickIsBettingQualified = bettingQualifiedTopPick && isPrimaryPick && !consecutiveView;
                  const badgeTitle = isPrimaryPick
                    ? qualificationTitle
                    : "Secondary ranked markets are rank-only; only the primary Top-1 can be Betting-Qualified.";
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <PickQualificationBadge qualified={pickIsBettingQualified} title={badgeTitle} />
                      <RankingFactorsToggle market={m} />
                    </div>
                  );
                }}
              />
            </Section>

            {/* VALUE BETS */}
            {availableValueBets.length > 0 && fixture.state === "pre" && (
              <Section
                id="sec-value"
                title="VALUE BETS — Edge Over Bookmaker"
                subtitle={`Markets where oracle probability exceeds bookmaker implied probability`}
              >
                <div className="space-y-2">
                  {availableValueBets.slice(0, 8).map((v, i) => (
                    <div key={i} className="bg-slate-800 rounded-lg p-3 border border-emerald-500/20">
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div>
                          <div className="text-sm font-bold text-white">{v.market.name}</div>
                          <span className="rounded bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-xs font-mono font-bold text-emerald-300">
                            {v.market.selection}
                          </span>
                        </div>
                        <div className="text-right">
                          <div className="text-lg font-extrabold font-mono text-emerald-300">+{formatPercentPoints(v.valueEdge, 1)}</div>
                          <div className="text-[10px] text-slate-400">value edge</div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">ORACLE</div>
                          <div className="font-mono font-bold text-amber-300">{formatPercentPoints(v.oracleProbability, 1)}</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">BOOK IMPLIED</div>
                          <div className="font-mono font-bold text-slate-300">{formatPercentPoints(v.bookImpliedProbability, 1)}</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">BOOK ODDS</div>
                          <div className="font-mono font-bold text-white">{formatFixed(v.bookDecimalOdds, 2)}</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">KELLY STAKE</div>
                          <div className="font-mono font-bold text-cyan-300">{formatPercentPoints(v.kellyStake, 1)}</div>
                        </div>
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[10px] font-mono text-slate-400">
                        <span>Expected ROI: <strong className={isFiniteNumber(v.expectedROI) && v.expectedROI > 0 ? "text-emerald-300" : "text-slate-300"}>{isFiniteNumber(v.expectedROI) && v.expectedROI > 0 ? "+" : ""}{formatPercentPoints(v.expectedROI, 1)}</strong></span>
                        <span>{v.provider}</span>
                      </div>
                      {isFiniteNumber(v.kellyStake) && v.kellyStake > 0 && isFiniteNumber(v.bookDecimalOdds) ? (
                        <div className="mt-2 bg-emerald-500/5 border border-emerald-500/20 rounded p-2 text-xs text-emerald-300 font-mono">
                          Bankroll $1000 → Recommended stake: <strong>${formatFixed(v.kellyStake * 1000, 2)}</strong> at {formatFixed(v.bookDecimalOdds, 2)} odds → Potential return: <strong>${formatFixed(v.kellyStake * 1000 * v.bookDecimalOdds, 2)}</strong>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </Section>
            )}

            {/* Safe / Ultra-Safe Modes */}
            <div id="sec-safe-modes" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <Section title="SAFE MODE" subtitle="Hit Rate > 80% · DI < 8% · Tight CI">
                {result.safeMode.length ? <MarketTable markets={result.safeMode} /> : <Empty />}
              </Section>
              <Section title="ULTRA-SAFE MODE" subtitle="Hit Rate > 93% · CI-Lower > 88%">
                {result.ultraSafe.length ? <MarketTable markets={result.ultraSafe} /> : <Empty />}
              </Section>
            </div>

            {/* Lineups & H2H */}
            <div id="sec-lineups" className="space-y-4">
              {summary?.lineupAvailable ? (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <LineupPanel title={`${fixture.home.name} Confirmed XI`} players={summary.homeLineup} />
                  <LineupPanel title={`${fixture.away.name} Confirmed XI`} players={summary.awayLineup} />
                </div>
              ) : (
                <Section title="LINEUPS STATUS" subtitle="Confirmed XIs publish ~1 hour before kickoff">
                  <p className="text-sm text-slate-400">
                    Lineups not yet published for this fixture. The oracle is running on recent-form and market signals.
                  </p>
                </Section>
              )}

              {summary?.h2h?.length ? (
                <Section title="HEAD-TO-HEAD HISTORY" subtitle="Real prior match outcomes">
                  <div className="space-y-1.5 text-sm">
                    {summary.h2h.map((g, i) => (
                      <div key={i} className="flex items-center justify-between rounded-md border border-slate-700 px-3 py-2 font-mono">
                        <span className="text-slate-400 text-xs">{g.date?.slice(0, 10)}</span>
                        <span className="text-slate-200">
                          {g.home} <span className="font-bold text-amber-300 mx-2">{g.score}</span> {g.away}
                        </span>
                      </div>
                    ))}
                  </div>
                </Section>
              ) : null}
            </div>

            {/* Post-match boxscore */}
            {fixture.state === "post" ? (
              <BoxscorePanel leagueSlug={fixture.leagueSlug} eventId={fixture.id} homeName={fixture.home.name} awayName={fixture.away.name} />
            ) : null}

            {/* POST-MATCH TOP 10 VERIFICATION */}
            {(fixture.state === "post" || (fixture.home.score !== null && fixture.away.score !== null)) && verification ? (
              <Section
                id="sec-verified"
                title="POST-MATCH TOP 10 VERIFICATION"
                subtitle={`Oracle predictions verified against real ESPN boxscore · Final Score: ${fixture.home.name} ${fixture.home.score} - ${fixture.away.score} ${fixture.away.name}`}
              >
                <div className="bg-slate-800 rounded-lg p-4 mb-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-sm text-slate-300 font-mono">Accuracy Score</div>
                      <div className="text-3xl font-extrabold font-mono text-emerald-300">
                        {verification.hitCount}/{verification.evaluatedCount}
                        <span className="text-lg ml-2 text-emerald-400">
                          ({formatStat(verification.accuracy, 0)}%)
                        </span>
                      </div>
                    </div>
                    <div className={`rounded-lg px-4 py-2 text-center font-mono text-sm font-bold ${
                      verification.hitCount === verification.evaluatedCount
                        ? "bg-emerald-500/20 border border-emerald-500/40 text-emerald-300"
                        : "bg-amber-500/20 border border-amber-500/40 text-amber-300"
                    }`}>
                      {verification.hitCount === verification.evaluatedCount ? "PERFECT" : "VERIFIED"}
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  {result.top10.map((m, i) => {
                    const bgColor = m.outcome === "HIT" ? "bg-emerald-500/5 border-emerald-500/30" : m.outcome === "MISS" ? "bg-rose-500/5 border-rose-500/30" : "bg-slate-800 border-slate-700";
                    const bs = boxscore;
                    const actual = getActualStat(m.name, fixture, bs);
                    const line = parseFloat(m.name.split("O/U ")[1]);
                    return (
                      <div key={m.id} className={`rounded-lg border ${bgColor} p-4`}>
                        <div className="flex items-center gap-3">
                          <span className="font-mono text-slate-500 w-6 text-right text-lg">{i + 1}.</span>
                          <OutcomeBadge outcome={m.outcome} />
                          <div className="flex-1 min-w-0">
                            <div className="font-bold text-white">{m.name}</div>
                            <div className="text-xs text-amber-300 font-mono mt-0.5">{m.family}</div>
                          </div>
                          <span className={`text-sm font-extrabold font-mono ${
                            m.outcome === "HIT" ? "text-emerald-300" : m.outcome === "MISS" ? "text-rose-300" : "text-slate-400"
                          }`}>
                            {m.outcome ?? "PENDING"}
                          </span>
                        </div>
                        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                          <div className="bg-slate-800 rounded-md p-2">
                            <div className="text-[10px] text-slate-500 font-mono uppercase">Predicted</div>
                            <div className="font-mono font-bold text-amber-300 text-sm">{m.selection}</div>
                            <div className="text-[10px] text-slate-500">Hit Rate: {formatPercentPoints(m.hitRate, 1)}</div>
                          </div>
                          <div className="bg-slate-800 rounded-md p-2">
                            <div className="text-[10px] text-slate-500 font-mono uppercase">Line</div>
                            <div className="font-mono font-bold text-white text-sm">{isFiniteNumber(line) ? formatStat(line, 1, "—") : "—"}</div>
                            <div className="text-[10px] text-slate-500">Threshold</div>
                          </div>
                          <div className="bg-slate-800 rounded-md p-2">
                            <div className="text-[10px] text-slate-500 font-mono uppercase">Actual</div>
                            <div className={`font-mono font-bold text-sm ${
                              m.outcome === "HIT" ? "text-emerald-300" : m.outcome === "MISS" ? "text-rose-300" : "text-slate-300"
                            }`}>
                              {actual !== null ? actual : "—"}
                            </div>
                            <div className="text-[10px] text-slate-500">Real Result</div>
                          </div>
                        </div>
                        {m.reason && (
                          <div className="mt-2 text-[11px] text-slate-400 font-mono">{m.reason}</div>
                        )}
                        <div className="mt-2">
                          <RankingFactorsToggle market={m} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Section>
            ) : null}

            {/* Full Market Registry */}
            <Section
              id="sec-registry"
              title="FULL MARKET REGISTRY"
              subtitle={`Scanned across 18 market families (${registry.length} lines shown)`}
              right={
                <button
                  onClick={() => setShowJson((s) => !s)}
                  className={`${OUTLINE_NEUTRAL} px-2.5 py-1 text-xs font-mono`}
                >
                  {showJson ? "Hide JSON" : "JSON Export"}
                </button>
              }
            >
              {/* Family filter chips */}
              <div className="mb-4 flex flex-wrap items-center gap-1.5 font-mono text-xs border-b border-slate-700 pb-3">
                <span className="text-amber-300 font-bold mr-1">FAMILIES:</span>
                <button
                  onClick={() => setFamilyFilter("ALL")}
                  className={`${CHIP} px-3 py-1 text-xs font-medium ${
                    familyFilter === "ALL" ? CHIP_ON_AMBER : CHIP_OFF
                  }`}
                >
                  All ({formatFixed(result.totalMarkets, 0)})
                </button>
                {families.map((f) => (
                  <button
                    key={f}
                    onClick={() => setFamilyFilter(f)}
                    className={`${CHIP} px-3 py-1 text-xs font-medium ${
                      familyFilter === f ? CHIP_ON_AMBER : CHIP_OFF
                    }`}
                  >
                    {f} ({formatFixed(result.familyCounts[f], 0)})
                  </button>
                ))}
              </div>

              {showJson && (
                <pre className="mb-4 max-h-80 overflow-auto rounded-lg border border-slate-700 bg-[#0F1117] p-3 text-[11px] text-emerald-300 font-mono">
                  {JSON.stringify({ match: result.input.match, date: result.input.date, markets: registry.slice(0, 30) }, null, 2)}
                </pre>
              )}
              <MarketTable markets={registry} />
            </Section>

            {/* Calibration & Rejections */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <Section title="REJECTED MARKETS" subtitle="Grade D (entropy/disagreement penalties)">
                {result.rejected.length ? (
                  <div className="grid grid-cols-1 gap-1.5 max-h-60 overflow-y-auto pr-1">
                    {result.rejected.map((m) => (
                      <div key={m.id} className="rounded-md border border-rose-500/20 bg-rose-500/5 px-3 py-1.5 text-xs">
                        <span className="text-slate-300 font-medium">{m.name}</span>
                        <span className="ml-2 text-rose-400 font-mono">✗ {m.rejectReason ?? "hitRate < 0.5"}</span>
                      </div>
                    ))}
                  </div>
                ) : <Empty />}
              </Section>
              <Section title="DATA PROVENANCE & CALIBRATION NOTES" subtitle="Real data tracking log">
                <ul className="space-y-1 text-xs text-slate-400 font-mono">
                  {result.calibrationNotes.map((n, i) => (
                    <li key={i}>• {n}</li>
                  ))}
                </ul>
              </Section>
            </div>
          </div>
        ) : cached?.partial ? (
          <div role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-6 text-sm text-amber-100">
            <div className="mb-2 font-mono font-bold">
              {selectedModeLifecycle?.label ?? "Pending"} — ranking {selectedMode}
            </div>
            <p className="text-amber-100/80">
              {selectedModeLifecycle?.reason === "global-deadline-expired"
                ? `The ${Math.round((cached?.lifecycle?.deadline_ms ?? 15_000) / 1_000)}-second match deadline was reached before this ranking mode finished. Completed modes and shared data are still available above.`
                : selectedModeLifecycle?.status === "failed"
                  ? "This ranking mode did not finish successfully. Other completed modes remain available; refresh to retry."
                  : "No prediction for this ranking mode was returned yet. Refresh to retry the unfinished work."}
            </p>
            <button
              type="button"
              onClick={() => loadRankings(fixture, true)}
              className={`${IX_BASE} mt-3 rounded-full border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 font-mono text-xs font-bold text-amber-100 hover:bg-amber-400/20`}
            >
              Retry pending analysis
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

const MODE_LABEL: Record<RankingMode, string> = {
  A: "A (Classic)",
  B: "B (12-Factor)",
  C: "C (Hybrid)",
  D: "D (Consensus)",
};

function RouteLifecyclePanel({ lifecycle }: { lifecycle?: MatchRouteLifecycle }) {
  if (!lifecycle) {
    return (
      <div role="status" className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">
        Partial response received. Some match enrichment or ranking work is still pending; use Refresh All to retry.
      </div>
    );
  }

  const sharedFields: Array<[string, RouteFieldLifecycle]> = [
    ["Summary", lifecycle.fields.summary],
    ["Recent form", lifecycle.fields.recent_form],
    ["Live stats", lifecycle.fields.live_stats],
    ["Bookmaker odds", lifecycle.fields.bookmaker_odds],
    ["Match enrichment", lifecycle.fields.real_match_enrichment],
    ["Persistence", lifecycle.fields.persistence],
  ];
  const statusClass = (field?: RouteFieldLifecycle) => field?.status === "complete"
    ? "text-emerald-300"
    : field?.status === "failed"
      ? "text-rose-300"
      : "text-amber-200";

  return (
    <div role="status" className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono">
        <strong>Partial match response · {lifecycle.deadline_expired ? "deadline reached" : "some work incomplete"}</strong>
        <span className="text-amber-100/70">{lifecycle.elapsed_ms} ms / {lifecycle.deadline_ms} ms</span>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {sharedFields.map(([label, field]) => (
          <span key={label} className={statusClass(field)}>{label}: {field.label}</span>
        ))}
        {MATCH_DETAIL_RANKING_MODES.map((mode) => {
          const field = lifecycle.fields.ranking_modes[mode];
          return (
            <span key={mode} className={statusClass(field)}>
              Ranking {mode}: {field?.label ?? "Not reported"}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function isRenderableTopPick(market: Market | undefined): market is Market {
  return !!market && (
    market.rejected === false || market.qualification?.status === "rank-only"
  ) &&
    typeof market.id === "string" && market.id.trim().length > 0 &&
    typeof market.name === "string" && market.name.trim().length > 0 &&
    typeof market.selection === "string" && market.selection.trim().length > 0;
}

function pickLabel(m: Market | undefined): string {
  if (!m) return "—";
  return m.name;
}

function fingerprintOf(picks: Market[] | undefined): string {
  const names = (picks ?? []).slice(0, 3).map((p) => p.name);
  return names.length ? `[${names.join(", ")}]` : "[empty]";
}

function RankingDebugPanel({
  selectedMode,
  result,
  cached,
  dataSource,
}: {
  selectedMode: RankingMode;
  result: EngineResult;
  cached: CachedRankings | null;
  dataSource: "cache" | "api";
}) {
  const primaryTop1 = result.top1[0];
  const top1 = isRenderableTopPick(primaryTop1)
    ? primaryTop1
    : result.top10.find(isRenderableTopPick);
  const cachedAt = cached ? formatUtcTime(cached.timestamp) : null;
  const sourceLabel =
    dataSource === "cache" && cachedAt
      ? `Source: cache (cached at ${cachedAt})`
      : "Source: API (fresh)";

  const colClass: Record<RankingMode, string> = {
    A: "bg-amber-500/20 border-amber-400/40",
    B: "bg-teal-500/20 border-cyan-400/40",
    C: "bg-purple-500/20 border-indigo-400/40",
    D: "bg-gradient-to-br from-yellow-200/20 via-amber-400/15 to-white/10 border-yellow-200/50",
  };

  const top3 = (mode: RankingMode): string[] =>
    (cached?.rankings[mode]?.prediction.top10 ?? []).slice(0, 3).map(pickLabel);

  return (
    <div className="rounded-lg border border-slate-700 bg-slate-900/80 p-3 font-mono text-xs space-y-3">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="font-bold text-slate-100">
          Ranking: {MODE_LABEL[selectedMode]}
        </span>
        <span className="text-amber-200">
          Top 1: {top1 ? pickLabel(top1) : "No eligible non-rejected market"}
        </span>
        <span className="text-slate-300">
          Score: {isFiniteNumber(top1?.compositeScore) ? formatStat(top1.compositeScore, 3, "Insufficient Data") : "Insufficient Data"}
        </span>
        <span className="text-slate-400">{sourceLabel}</span>
      </div>
      {result.noUsableEvidence ? (
        <p role="status" className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-200">
          No usable evidence exists across the registry. No ranking was fabricated.
        </p>
      ) : result.rankOnlyRanking ? (
        <p role="status" className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">
          Rank-only evidence pool: picks retain their original market rejection and verifiability flags. This is not betting approval.
        </p>
      ) : result.registryFallback ? (
        <p role="status" className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] text-amber-200">
          Legacy registry fallback: use for diagnostic ranking only; original rejection and verifiability status is preserved. This is not betting approval.
        </p>
      ) : null}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {(["A", "B", "C", "D"] as RankingMode[]).map((mode) => (
          <div key={mode} className={`rounded-md border p-2 ${colClass[mode]}`}>
            <div className="mb-1 font-bold text-slate-100">{MODE_LABEL[mode]}</div>
            <ol className="list-decimal list-inside space-y-0.5 text-slate-200">
              {top3(mode).map((name, i) => (
                <li key={`${mode}-${i}`} className="truncate" title={name}>{name}</li>
              ))}
              {top3(mode).length === 0 ? <li>—</li> : null}
            </ol>
          </div>
        ))}
      </div>

      <div className="space-y-0.5 text-[10px] text-slate-400">
        {(["A", "B", "C", "D"] as RankingMode[]).map((mode) => (
          <div key={`fp-${mode}`}>
            Fingerprint {mode}: {fingerprintOf(cached?.rankings[mode]?.prediction.top10)}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * One pill-shaped ranking-mode button. Four of these are always visible at
 * the top of the match detail panel. The active chip is highlighted with a
 * mode-specific color (Classic A = amber/gold, 12-Factor B = teal/blue,
 * Hybrid C = purple/indigo, Consensus D = gold/white); inactive chips are dimmed but clearly clickable
 * with a hover effect. Switching is instant — no network call, no spinner.
 */
function RankingChip({
  mode,
  label,
  description,
  active,
  onSelect,
}: {
  mode: RankingMode;
  label: string;
  description: string;
  active: boolean;
  onSelect: (mode: RankingMode) => void;
}) {
  // Color per mode — exactly matches the task spec:
  //   A = amber/gold   B = teal/blue   C = purple/indigo   D = gold/white consensus
  const ACTIVE_STYLE: Record<RankingMode, string> = {
    A: "bg-gradient-to-r from-amber-500 to-yellow-500 text-white shadow-lg shadow-amber-500/40 ring-2 ring-amber-300/60",
    B: "bg-gradient-to-r from-teal-500 to-cyan-600 text-white shadow-lg shadow-teal-500/40 ring-2 ring-cyan-300/60",
    C: "bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-lg shadow-purple-600/40 ring-2 ring-purple-300/60",
    D: "bg-gradient-to-r from-yellow-200 via-amber-300 to-white text-slate-950 shadow-lg shadow-yellow-300/40 ring-2 ring-white/70",
  };
  const INACTIVE_STYLE =
    "bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-white border border-slate-700 hover:border-slate-500";

  return (
    <button
      type="button"
      onClick={() => onSelect(mode)}
      title={`Choose ranking system — ${description}`}
      aria-pressed={active}
      className={`${IX_BASE} flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-xs font-bold tracking-wider transition-all duration-200 ${
        active ? `${ACTIVE_STYLE[mode]} scale-105` : `${INACTIVE_STYLE} hover:scale-105`
      }`}
    >
      {label}
    </button>
  );
}

/** Shared interaction baseline (matches the project's `IX` design token). */
const IX_BASE =
  "cursor-pointer select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-300/60 active:scale-95";

function DeepStatsDashboard({
  stats,
  fieldSources,
  statsFieldLifecycle,
  homeName,
  awayName,
}: {
  stats: DeepStatsVector;
  fieldSources?: EngineResult["fieldSources"];
  statsFieldLifecycle?: EngineResult["statsFieldLifecycle"];
  homeName: string;
  awayName: string;
}) {
  const missingValueLabel = (metric?: CanonicalMetricKey): string => {
    const state = metric ? statsFieldLifecycle?.[metric] : undefined;
    if (state?.status === "exhausted") return "N/A";
    if (state?.status === "deferred" || state?.status === "unresolved") return "Pending";
    return "Not reported";
  };
  const format = (
    value: unknown,
    metric?: CanonicalMetricKey,
    digits = 1,
    suffix = "",
  ): string => {
    if (value === null || value === undefined) return missingValueLabel(metric);
    const numericValue = typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
    if (!Number.isFinite(numericValue)) return "Insufficient Data";
    return `${numericValue.toFixed(digits)}${suffix}`;
  };
  const sourceText = (
    side: "home" | "away",
    key: DeepStatsValueKey,
    fallbackFields: StatField[] = [],
  ) => {
    const provenance = stats.provenance?.[key];
    const source = provenance?.source ?? fallbackFields
      .map((field) => fieldSources?.[side]?.[field])
      .find((value): value is string => Boolean(value));
    if (!source) return "Source not reported";
    return `${source}${provenance?.samples !== undefined ? ` · n=${provenance.samples}` : ""}`;
  };
  const rows: Array<{
    home: string;
    label: string;
    away: string;
    homeSource: string;
    awaySource: string;
  }> = [
    {
      home: format(stats.homeXg, "team_xG", 2),
      label: "Expected Goals (xG)",
      away: format(stats.awayXg, "team_xG", 2),
      homeSource: sourceText("home", "homeXg", ["xg"]),
      awaySource: sourceText("away", "awayXg", ["xg"]),
    },
    {
      home: format(stats.homeXga, "team_xGA", 2),
      label: "Expected Goals Against (xGA)",
      away: format(stats.awayXga, "team_xGA", 2),
      homeSource: sourceText("home", "homeXga", ["xga"]),
      awaySource: sourceText("away", "awayXga", ["xga"]),
    },
    {
      home: `${format(stats.homeGfAvg, "goals_scored", 2)} / ${format(stats.homeGaAvg, "goals_conceded", 2)}`,
      label: "Goals Scored / Conceded per 90",
      away: `${format(stats.awayGfAvg, "goals_scored", 2)} / ${format(stats.awayGaAvg, "goals_conceded", 2)}`,
      homeSource: `GF: ${sourceText("home", "homeGfAvg")} · GA: ${sourceText("home", "homeGaAvg")}`,
      awaySource: `GF: ${sourceText("away", "awayGfAvg")} · GA: ${sourceText("away", "awayGaAvg")}`,
    },
    {
      home: format(stats.homeSotAvg), label: "SOT per match", away: format(stats.awaySotAvg),
      homeSource: sourceText("home", "homeSotAvg", ["shotsOnTarget"]),
      awaySource: sourceText("away", "awaySotAvg", ["shotsOnTarget"]),
    },
    {
      home: format(stats.homeCornersAvg, "corner_average_per_game"), label: "Corners per match", away: format(stats.awayCornersAvg, "corner_average_per_game"),
      homeSource: sourceText("home", "homeCornersAvg", ["avgCornersPerGame"]),
      awaySource: sourceText("away", "awayCornersAvg", ["avgCornersPerGame"]),
    },
    {
      home: format(stats.homeCardsAvg), label: "Yellow Cards per match", away: format(stats.awayCardsAvg),
      homeSource: sourceText("home", "homeCardsAvg", ["avgCardsPerGame"]),
      awaySource: sourceText("away", "awayCardsAvg", ["avgCardsPerGame"]),
    },
    {
      home: format(stats.homeFoulsAvg), label: "Fouls Committed per match", away: format(stats.awayFoulsAvg),
      homeSource: sourceText("home", "homeFoulsAvg", ["fouls"]),
      awaySource: sourceText("away", "awayFoulsAvg", ["fouls"]),
    },
    {
      home: format(stats.homePossessionPct, undefined, 0, "%"), label: "Possession Share Baseline", away: format(stats.awayPossessionPct, undefined, 0, "%"),
      homeSource: sourceText("home", "homePossessionPct", ["possession"]),
      awaySource: sourceText("away", "awayPossessionPct", ["possession"]),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="overflow-x-auto rounded-lg border border-slate-700 bg-slate-800 p-4">
        <table className="w-full min-w-[600px] text-center text-xs font-mono">
          <thead>
            <tr className="border-b border-slate-700 text-slate-400 text-[11px] uppercase">
              <th className="py-2 text-left font-sans text-amber-300">{homeName}</th>
              <th className="py-2 px-3">Metric</th>
              <th className="py-2 text-right font-sans text-amber-300">{awayName}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700 text-slate-200">
            {rows.map((row) => (
              <tr key={row.label}>
                <td className="py-2 pr-2 text-left font-bold text-amber-300">
                  <div>{row.home}</div>
                  <div className="mt-0.5 break-words text-[9px] font-normal leading-tight text-slate-500">Source: {row.homeSource}</div>
                </td>
                <td className="py-2 px-3 text-slate-400 font-sans">{row.label}</td>
                <td className="py-2 pl-2 text-right font-bold text-amber-300">
                  <div>{row.away}</div>
                  <div className="mt-0.5 break-words text-[9px] font-normal leading-tight text-slate-500">Source: {row.awaySource}</div>
                </td>
              </tr>
            ))}
            {isFiniteNumber(stats.marketHomeProb) &&
              isFiniteNumber(stats.marketDrawProb) &&
              isFiniteNumber(stats.marketAwayProb) ? (
                <tr className="bg-amber-400/5">
                  <td className="py-2 text-left font-bold text-emerald-300">{stats.marketHomeProb}%</td>
                  <td className="py-2 px-3 text-slate-300 font-sans font-medium">
                    De-vigged Bookmaker Implied Probs (1X2)
                    <div className="mt-0.5 text-[9px] font-normal text-slate-500">Source: {stats.marketOddsSource ?? "Source not reported"}</div>
                  </td>
                  <td className="py-2 text-right font-bold text-emerald-300">{stats.marketAwayProb}% (X: {stats.marketDrawProb}%)</td>
                </tr>
              ) : null}
          </tbody>
        </table>
      </div>
      <div>
        <div className="mb-2 text-xs font-semibold text-slate-300 uppercase tracking-wider">
          Observed Source Provenance
        </div>
        {stats.sources.length > 0 ? (
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 text-xs font-mono">
            {stats.sources.map((src) => (
              <div key={src.name} className="rounded-md border border-slate-700 p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-200">{src.name}</span>
                  {isFiniteNumber(src.trust) ? (
                    <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] text-emerald-300 font-bold">
                      Trust {formatFixed(src.trust, 1)}
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 text-[10px] text-slate-400">{src.coverage}</div>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-500">No per-field source provenance was available for this run.</p>
        )}
      </div>
    </div>
  );
}

function Empty() {
  return <p className="text-sm text-slate-500">No markets met these strict thresholds for this fixture.</p>;
}

function OddsView({ odds, home, away }: { odds: FixtureLite["odds"]; home: string; away: string }) {
  if (!odds) return null;
  return (
    <div className="space-y-2 text-sm font-mono">
      {odds.details ? (
        <div className="flex justify-between">
          <span className="text-slate-400 font-sans text-xs">Handicap</span>
          <span className="font-bold text-slate-200">{odds.details}</span>
        </div>
      ) : null}
      {isFiniteNumber(odds.overUnder) ? (
        <div className="flex justify-between">
          <span className="text-slate-400 font-sans text-xs">Total Goals (O/U)</span>
          <span className="font-bold text-amber-300">{formatFixed(odds.overUnder, 1)}</span>
        </div>
      ) : null}
      <div className="grid grid-cols-3 gap-2 pt-1 text-center">
        <MlBox label={home} ml={odds.homeML} />
        <MlBox label="Draw" ml={odds.drawML} />
        <MlBox label={away} ml={odds.awayML} />
      </div>
    </div>
  );
}

function MlBox({ label, ml }: { label: string; ml: number | null | undefined }) {
  return (
    <div className="rounded-md border border-slate-700 px-2 py-2">
      <div className="text-[10px] uppercase text-slate-400 font-sans">{label}</div>
      <div className="font-mono text-slate-200 font-bold">
        {!isFiniteNumber(ml) ? "—" : ml > 0 ? `+${ml}` : ml}
      </div>
    </div>
  );
}

function FormPanel({ title, form }: { title: string; form: TeamForm | null }) {
  return (
    <Section title={`Form · ${title}`} subtitle={form ? `Last ${form.games.length} · ${formatFixed(form.points, 0)} pts` : "Recent matches"}>
      {form && form.games.length ? (
        <div className="space-y-2">
          <div className="flex gap-1.5">
            {form.games.map((g, i) => (
              <span
                key={i}
                title={`${g.atVs} ${g.opponent} ${g.scoreFor}-${g.scoreAgainst}`}
                className={`flex h-7 w-7 items-center justify-center rounded text-xs font-bold font-mono ${
                  g.result === "W" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                  : g.result === "L" ? "bg-rose-500/20 text-rose-300 border border-rose-500/30"
                  : "bg-slate-500/20 text-slate-300 border border-slate-500/30"
                }`}
              >
                {g.result}
              </span>
            ))}
          </div>
          <div className="text-xs text-slate-400 font-mono">
            GF Avg: <strong className="text-slate-200">{formatFixed(form.gfAvg, 2)}</strong> · GA Avg: <strong className="text-slate-200">{formatFixed(form.gaAvg, 2)}</strong>
          </div>
        </div>
      ) : (
        <p className="text-sm text-slate-500">Form feed unavailable.</p>
      )}
    </Section>
  );
}

function LineupPanel({ title, players }: { title: string; players: MatchSummary["homeLineup"] }) {
  const starters = players.filter((p) => p.starter);
  return (
    <Section title={title} subtitle={`${starters.length} starters`}>
      <div className="grid grid-cols-2 gap-2 text-xs">
        {starters.map((p, i) => (
          <div key={i} className="flex items-center gap-2 rounded border border-slate-700 px-2 py-1">
            <span className="w-5 font-mono text-slate-400 font-bold">{p.jersey ?? "-"}</span>
            <span className="flex-1 truncate text-slate-200">{p.name}</span>
            <span className="text-[10px] font-mono text-amber-300">{p.position}</span>
          </div>
        ))}
      </div>
    </Section>
  );
}

function BoxscorePanel({ leagueSlug, eventId, homeName, awayName }: {
  leagueSlug: string; eventId: string; homeName: string; awayName: string;
}) {
  const [stats, setStats] = useState<Array<{ name: string; home: string; away: string }>>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/boxscore?league=${leagueSlug}&event=${eventId}`)
      .then((r) => r.json())
      .then((d: { stats?: Array<{ name: string; home: string; away: string }> }) => setStats(d.stats ?? []))
      .catch(() => setStats([]))
      .finally(() => setLoading(false));
  }, [leagueSlug, eventId]);

  if (loading || stats.length === 0) return null;

  return (
    <Section title="FINAL MATCH STATISTICS" subtitle="Real post-match boxscore from ESPN live feed">
      <div className="rounded-lg bg-slate-900 overflow-hidden">
        <div className="grid grid-cols-3 text-center text-xs font-mono px-3 py-2 bg-slate-800">
          <span className="text-amber-300 font-bold text-left">{homeName}</span>
          <span className="text-slate-400">Stat</span>
          <span className="text-amber-300 font-bold text-right">{awayName}</span>
        </div>
        {stats.map((s, i) => {
          const h = parseFloat(s.home) || 0;
          const a = parseFloat(s.away) || 0;
          const total = h + a || 1;
          const hPct = (h / total) * 100;
          return (
            <div key={i} className="px-3 py-1.5 border-t border-slate-700">
              <div className="grid grid-cols-3 text-center text-xs">
                <span className={`text-left font-mono ${h >= a ? "text-white font-bold" : "text-slate-300"}`}>{s.home}</span>
                <span className="text-slate-400 text-[11px]">{s.name}</span>
                <span className={`text-right font-mono ${a >= h ? "text-white font-bold" : "text-slate-300"}`}>{s.away}</span>
              </div>
              <div className="mt-1 flex h-1 rounded-full bg-emerald-500/20 overflow-hidden">
                <div className="bg-amber-400/70" style={{ width: `${hPct}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

function LiveMatchCentre({ leagueSlug, eventId, isLive }: { leagueSlug: string; eventId: string; isLive: boolean }) {
  const [data, setData] = useState<{
    keyEvents: Array<{ minute: string; type: string; text: string; team?: string }>;
    commentary: Array<{ minute: string; text: string }>;
    stats: Array<{ name: string; home: string; away: string }>;
    homeTeam: string;
    awayTeam: string;
  } | null>(null);
  const [tab, setTab] = useState<"events" | "stats" | "commentary">("events");

  useEffect(() => {
    function load() {
      fetch(`/api/live-centre?league=${leagueSlug}&event=${eventId}`)
        .then((r) => r.json())
        .then((d: typeof data & { error?: string }) => { if (!d?.error) setData(d); })
        .catch(() => {});
    }
    load();
    if (isLive) {
      const t = setInterval(load, 30000);
      return () => clearInterval(t);
    }
  }, [leagueSlug, eventId, isLive]);

  if (!data) return null;

  return (
    <Section
      id="sec-live-centre"
      title={isLive ? "LIVE MATCH CENTRE" : "MATCH CENTRE"}
      subtitle={isLive ? "Auto-refreshing every 30s" : "Key events, stats & commentary"}
    >
      <div className="flex gap-1.5 mb-4 font-mono text-xs">
        {(["events", "stats", "commentary"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`${CHIP} px-3 py-1 text-xs font-semibold capitalize ${
              tab === t ? CHIP_ON_AMBER : CHIP_OFF
            }`}
          >
            {t === "events" ? "Key Events" : t === "stats" ? "Match Stats" : "Commentary"}
          </button>
        ))}
        {isLive && (
          <span className="flex items-center gap-1.5 ml-auto text-rose-400 font-bold font-mono text-xs">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-rose-500" />
            </span>
            LIVE
          </span>
        )}
      </div>

      {tab === "events" && (
        <div className="space-y-1.5 max-h-96 overflow-y-auto pr-1">
          {data.keyEvents.length === 0 ? (
            <p className="text-sm text-slate-500 font-mono">No key events yet.</p>
          ) : data.keyEvents.map((e, i) => (
            <div key={i} className="flex items-center gap-3 bg-slate-800 rounded-md px-3 py-2">
              <span className="font-mono text-xs text-amber-300 w-8 text-right font-bold">{e.minute}</span>
              <EventIcon type={e.type} />
              <div className="flex-1 min-w-0">
                <span className="text-sm text-white">{e.text}</span>
                {e.team && <span className="text-[10px] text-slate-400 ml-2 font-mono">({e.team})</span>}
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "stats" && (
        <div className="bg-slate-800 rounded-lg overflow-hidden">
          <div className="grid grid-cols-3 text-center text-xs font-mono px-3 py-2 bg-slate-800 font-bold">
            <span className="text-amber-300 text-left">{data.homeTeam}</span>
            <span className="text-slate-400">Stat</span>
            <span className="text-amber-300 text-right">{data.awayTeam}</span>
          </div>
          {data.stats.length === 0 ? (
            <p className="text-sm text-slate-500 font-mono p-4 text-center">Stats not yet available.</p>
          ) : data.stats.map((s, i) => {
            const h = parseFloat(s.home) || 0;
            const a = parseFloat(s.away) || 0;
            const total = h + a || 1;
            return (
              <div key={i} className="px-3 py-2 border-t border-slate-700">
                <div className="grid grid-cols-3 text-center text-xs">
                  <span className={`text-left font-mono ${h >= a ? "text-white font-bold" : "text-slate-300"}`}>{s.home}</span>
                  <span className="text-slate-400 text-[11px]">{s.name}</span>
                  <span className={`text-right font-mono ${a >= h ? "text-white font-bold" : "text-slate-300"}`}>{s.away}</span>
                </div>
                <div className="mt-1 flex h-1 rounded-full bg-slate-800 overflow-hidden">
                  <div className="bg-amber-400/70" style={{ width: `${(h / total) * 100}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {tab === "commentary" && (
        <div className="space-y-1 max-h-96 overflow-y-auto pr-1">
          {data.commentary.length === 0 ? (
            <p className="text-sm text-slate-500 font-mono">No commentary available.</p>
          ) : data.commentary.map((c, i) => (
            <div key={i} className="flex gap-3 bg-slate-800 rounded px-3 py-2 text-xs">
              <span className="font-mono text-amber-300 w-8 text-right font-bold shrink-0">{c.minute}</span>
              <span className="text-slate-200">{c.text}</span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}
