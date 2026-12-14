"use client";

import type { CanonicalFixtureFieldStates } from "@/lib/data/oracleContract";
import { actualResultLabel, verifiedActualScore } from "@/lib/performance/resultState";
import { OracleFieldLifecyclePanel } from "../../_components/OracleFieldLifecyclePanel";
import { useCallback, useEffect, useRef, useState } from "react";
import { TeamBadge, formatUtcDateTime, utcFixtureStatus } from "../../_components/ui";
import {
  NAV_PILL_PREMIUM,
  GLASS_PANEL,
} from "../../_components/design";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SureCornerMarketType =
  | "Total Corners"
  | "Team 1 Corners"
  | "Team 2 Corners"
  | "Corner Winner"
  | "Corner Handicap";

export type SureCornerDataQuality = "real" | "mixed" | "synthetic";

export interface SureCornerConfidenceBreakdown {
  dataQuality: SureCornerDataQuality;
  /** Out of 40. */
  dataQualityPoints: number;
  /** Distinct real aggregator sources backing the prediction. */
  sourceCount: number;
  /** Out of 30. */
  sourceAgreementPoints: number;
  /** 0–100 — share of required inputs grounded in team-specific data. */
  completenessPct: number;
  /** Out of 30. */
  completenessPoints: number;
}

export interface SureCornerMarket {
  id: string;
  marketType: SureCornerMarketType;
  name: string;
  selection: string;
  line: number | null;
  hitRate: number;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  reason: string;
  /** Optional (added by the API) — where this market's stats came from. */
  dataQuality?: SureCornerDataQuality;
  /** Optional — 0–100 model-confidence score. */
  confidenceScore?: number;
  /** Optional — e.g. "SportScore (Real)" / "Synthetic Baseline (League Avg)". */
  dataSourceDetail?: string;
  /** Optional — per-factor breakdown for the hover tooltip. */
  confidenceBreakdown?: SureCornerConfidenceBreakdown;
}

export interface SureCornerMatch {
  fixtureId: string;
  homeTeam: string;
  awayTeam: string;
  homeLogo: string | null;
  awayLogo: string | null;
  league: string;
  leagueSlug: string;
  leagueTier: number;
  date: string;
  confidence: "HIGH";
  realStats: true;
  statsSource: string;
  /** Canonical stats lifecycle and provenance returned by the Oracle API. */
  statsFieldLifecycle?: CanonicalFixtureFieldStates;
  /** Optional – added by the API but omitted in the page's local type. */
  dataAvailability?: "HIGH" | "MEDIUM" | "LOW";
  /** Scores are displayed only when a trusted result provider verified them. */
  homeScore?: number | null;
  awayScore?: number | null;
  actualResultStatus?: string;
  actualResultSource?: string | null;
  actualResultReason?: string | null;
  predictedCorners: {
    home: number;
    away: number;
    difference: number;
    strongerTeam: string | null;
  };
  markets: SureCornerMarket[];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const formatDateTime = formatUtcDateTime;

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

const STATUS_BADGE: Record<"LIVE" | "FINISHED" | "UPCOMING", string> = {
  LIVE: "animate-pulse bg-rose-500/20 text-rose-300 ring-1 ring-rose-400/40",
  FINISHED: "bg-slate-500/20 text-slate-300 ring-1 ring-slate-500/30",
  UPCOMING: "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30",
};

const CONFIDENCE_PILL: Record<"HIGH" | "MEDIUM" | "LOW", string> = {
  HIGH: "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30",
  MEDIUM: "bg-amber-500/15 text-amber-300 ring-1 ring-amber-500/30",
  LOW: "bg-rose-500/15 text-rose-300 ring-1 ring-rose-500/30",
};

const OUTCOME_PILL: Record<string, string> = {
  WIN: "bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/30",
  LOSS: "bg-rose-500/20 text-rose-300 ring-1 ring-rose-500/30",
  PUSH: "bg-sky-500/15 text-sky-300 ring-1 ring-sky-500/30",
  VOID: "bg-slate-500/20 text-slate-400 ring-1 ring-slate-500/30",
  PENDING: "bg-slate-700/40 text-slate-400 ring-1 ring-slate-600/40",
};

const MARKET_TONES: Record<SureCornerMarketType, string> = {
  "Total Corners": "border-cyan-400/30 bg-cyan-400/10 text-cyan-200",
  "Team 1 Corners": "border-amber-400/30 bg-amber-400/10 text-amber-200",
  "Team 2 Corners": "border-violet-400/30 bg-violet-400/10 text-violet-200",
  "Corner Winner": "border-emerald-400/30 bg-emerald-400/10 text-emerald-200",
  "Corner Handicap": "border-rose-400/30 bg-rose-400/10 text-rose-200",
};

// ─── Data Quality / Confidence Score (why a 90%+ hit rate can still fail) ────

const DATA_QUALITY_BADGE: Record<
  SureCornerDataQuality,
  { label: string; name: string; tone: string; tooltip: string }
> = {
  real: {
    label: "🔵 Real",
    name: "Real",
    tone: "border-cyan-400/40 bg-cyan-500/15 text-cyan-200",
    tooltip: "Based on real team-specific stats",
  },
  mixed: {
    label: "🟡 Mixed",
    name: "Mixed",
    tone: "border-amber-400/40 bg-amber-500/15 text-amber-200",
    tooltip:
      "One team had real stats, the other fell back to the synthetic league-average baseline",
  },
  synthetic: {
    label: "⚪ Synthetic",
    name: "Synthetic",
    tone: "border-slate-400/30 bg-slate-500/15 text-slate-300",
    tooltip: "Based on the synthetic baseline (league averages), not team-specific stats",
  },
};

/** Colour gradient for the numeric confidence score. */
function confidenceScoreTone(score: number): string {
  if (score >= 80) return "bg-teal-500/15 text-teal-300 ring-1 ring-teal-400/30";
  if (score >= 50) return "bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30";
  return "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/30";
}

/** Multi-line hover tooltip mirroring the confidence breakdown spec. */
function confidenceTooltip(market: SureCornerMarket): string | undefined {
  const score = market.confidenceScore;
  if (typeof score !== "number") return market.dataSourceDetail;
  const b = market.confidenceBreakdown;
  const lines = [`Confidence: ${score}`];
  if (b) {
    lines.push(
      `• Data Quality: ${DATA_QUALITY_BADGE[b.dataQuality].name} (${b.dataQualityPoints}/40)`,
      `• Source Agreement: ${
        b.sourceCount >= 2
          ? `${b.sourceCount} sources agree`
          : b.sourceCount === 1
            ? "1 source (no cross-check)"
            : "No real sources"
      } (${b.sourceAgreementPoints}/30)`,
      `• Stat Completeness: ${
        b.completenessPct >= 100
          ? "All stats present"
          : b.completenessPct <= 0
            ? "No team-specific stats"
            : `${Math.round(b.completenessPct)}% of stats present`
      } (${b.completenessPoints}/30)`,
    );
  }
  if (market.dataSourceDetail) lines.push(`Source: ${market.dataSourceDetail}`);
  return lines.join("\n");
}

// ─── MatchOverlay ─────────────────────────────────────────────────────────────

interface MatchOverlayProps {
  match: SureCornerMatch;
  now?: number | null;
  onClose: () => void;
}

export default function MatchOverlay({ match, now = null, onClose }: MatchOverlayProps) {
  // Animation state: mount → animate-in → visible → animate-out → unmount
  const [visible, setVisible] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // Animate in on mount
  useEffect(() => {
    // rAF ensures the element is painted before the class change
    const id = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(id);
  }, []);

  // Animate out, then call onClose when the transition ends
  const handleClose = useCallback(() => {
    setVisible(false);
  }, []);

  const handleTransitionEnd = useCallback(() => {
    if (!visible) onClose();
  }, [visible, onClose]);

  // Escape key closes the overlay
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleClose]);

  // Prevent background scroll while overlay is open
  useEffect(() => {
    const original = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = original; };
  }, []);

  // Focus trap: move focus into the panel on mount
  useEffect(() => {
    if (panelRef.current) panelRef.current.focus();
  }, []);

  const status = utcFixtureStatus(match.date, now);

  // Markets sorted by hitRate descending
  const sortedMarkets = [...match.markets].sort((a, b) => b.hitRate - a.hitRate);

  const verifiedScore = verifiedActualScore(match);
  const resultStateLabel = verifiedScore ? null : actualResultLabel(match);

  return (
    // Full-screen backdrop
    <div
      aria-modal="true"
      role="dialog"
      aria-label={`${match.homeTeam} vs ${match.awayTeam} corner markets`}
      className={[
        "fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-6",
        "bg-black/70 backdrop-blur-sm",
        "transition-opacity duration-300",
        visible ? "opacity-100" : "opacity-0",
      ].join(" ")}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
      onTransitionEnd={handleTransitionEnd}
    >
      {/* Glass panel */}
      <div
        ref={panelRef}
        tabIndex={-1}
        className={[
          "relative flex flex-col",
          "w-full h-full sm:w-[90vw] sm:max-w-5xl sm:h-[80vh] sm:rounded-2xl",
          "bg-slate-900/90 backdrop-blur-xl border border-white/10",
          "focus:outline-none",
          "transition-all duration-300 ease-out",
          visible ? "scale-100 opacity-100" : "scale-95 opacity-0",
        ].join(" ")}
      >
        {/* ── Scrollable content area ── */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">

          {/* ── Match Header ── */}
          <div className={`${GLASS_PANEL} rounded-2xl p-4 sm:p-5 space-y-4`}>
            {/* League + date row */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-slate-400">
                <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-1 text-amber-200">
                  Tier {match.leagueTier}
                </span>
                <span>{match.league}</span>
              </div>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider ${STATUS_BADGE[status]}`}
              >
                {status === "LIVE" && (
                  <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                )}
                {status}
              </span>
            </div>

            {/* Teams */}
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 sm:gap-6">
              {/* Home */}
              <div className="flex min-w-0 items-center justify-end gap-2 sm:gap-3">
                <span className="truncate text-right text-lg font-extrabold text-white sm:text-2xl">
                  {match.homeTeam}
                </span>
                <TeamBadge logo={match.homeLogo} name={match.homeTeam} size={36} />
              </div>

              {/* Score or VS */}
              <div className="flex flex-col items-center gap-1">
                {verifiedScore ? (
                  <span
                    className="font-mono text-xl font-extrabold text-white sm:text-3xl"
                    title={`Verified by ${match.actualResultSource ?? "a trusted provider"}`}
                  >
                    {verifiedScore.homeScore} – {verifiedScore.awayScore}
                  </span>
                ) : (
                  <>
                    <span className="font-mono text-sm text-slate-500">VS</span>
                    <span
                      className="font-mono text-[10px] text-slate-500"
                      title={match.actualResultReason ?? undefined}
                    >
                      {resultStateLabel}
                    </span>
                  </>
                )}
                <span className="font-mono text-[10px] text-slate-500">
                  {formatDateTime(match.date)}
                </span>
              </div>

              {/* Away */}
              <div className="flex min-w-0 items-center justify-start gap-2 sm:gap-3">
                <TeamBadge logo={match.awayLogo} name={match.awayTeam} size={36} />
                <span className="truncate text-lg font-extrabold text-white sm:text-2xl">
                  {match.awayTeam}
                </span>
              </div>
            </div>

            {/* Engine expectations bar */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2 font-mono text-xs text-slate-400">
              <span>
                Expected corners:{" "}
                <strong className="text-slate-200">
                  {match.predictedCorners.home.toFixed(1)} — {match.predictedCorners.away.toFixed(1)}
                </strong>
              </span>
              <span>
                Δ{" "}
                <strong className="text-amber-200">
                  {match.predictedCorners.difference.toFixed(1)}
                </strong>
              </span>
              {match.predictedCorners.strongerTeam && (
                <span>
                  Edge:{" "}
                  <strong className="text-cyan-200">
                    {match.predictedCorners.strongerTeam}
                  </strong>
                </span>
              )}
            </div>
          </div>

          <OracleFieldLifecyclePanel fields={match.statsFieldLifecycle} />

          {/* ── Corner Markets Table ── */}
          <div>
            <div className="mb-3 flex items-center gap-2">
              <span className="text-base font-bold text-white sm:text-lg">Corner Markets</span>
              <span className="rounded-full border border-white/10 bg-white/[0.05] px-2 py-0.5 font-mono text-[11px] text-slate-400">
                {sortedMarkets.length} market{sortedMarkets.length !== 1 ? "s" : ""} · ranked by hit rate
              </span>
            </div>

            {/* Horizontally scrollable on mobile */}
            <div className="overflow-x-auto rounded-xl border border-white/[0.07]">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="border-b border-white/[0.07] bg-white/[0.03]">
                    <th className="whitespace-nowrap px-3 py-2.5 text-left font-mono text-[11px] uppercase tracking-wider text-slate-500">
                      Market
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-left font-mono text-[11px] uppercase tracking-wider text-slate-500">
                      Selection
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] uppercase tracking-wider text-slate-500">
                      Hit Rate
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-center font-mono text-[11px] uppercase tracking-wider text-slate-500">
                      Confidence
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 text-center font-mono text-[11px] uppercase tracking-wider text-slate-500">
                      Outcome
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05]">
                  {sortedMarkets.map((market, idx) => {
                    const isTop = idx === 0;
                    const outcome =
                      status === "FINISHED"
                        ? // The API may embed an outcome string in reasons; default PENDING
                          "PENDING"
                        : "PENDING";

                    return (
                      <tr
                        key={market.id}
                        className={[
                          "transition-colors",
                          isTop
                            ? "bg-amber-400/[0.06] hover:bg-amber-400/[0.10]"
                            : "hover:bg-white/[0.03]",
                        ].join(" ")}
                      >
                        {/* Market name + type badge + data quality badge */}
                        <td className="px-3 py-3">
                          <div className="flex flex-col gap-1">
                            <span
                              className={`inline-flex w-fit rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${MARKET_TONES[market.marketType]}`}
                            >
                              {market.marketType}
                            </span>
                            <span className="font-semibold text-slate-100">
                              {market.name}
                            </span>
                            {(market.dataQuality || market.dataSourceDetail) && (
                              <span className="flex flex-wrap items-center gap-1.5">
                                {market.dataQuality && (
                                  <span
                                    title={DATA_QUALITY_BADGE[market.dataQuality].tooltip}
                                    className={`inline-flex w-fit rounded-full border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider ${DATA_QUALITY_BADGE[market.dataQuality].tone}`}
                                  >
                                    {DATA_QUALITY_BADGE[market.dataQuality].label}
                                  </span>
                                )}
                                {market.dataSourceDetail && (
                                  <span className="max-w-[240px] truncate font-mono text-[9px] text-slate-500">
                                    {market.dataSourceDetail}
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Selection */}
                        <td className="whitespace-nowrap px-3 py-3">
                          <span className="rounded-md border border-amber-400/20 bg-amber-400/10 px-2 py-1 font-bold text-amber-100">
                            {market.selection}
                          </span>
                        </td>

                        {/* Hit rate + numeric model confidence */}
                        <td className="whitespace-nowrap px-3 py-3 text-right">
                          <div className="flex flex-col items-end gap-1">
                            <span
                              className={`rounded-md px-2.5 py-1 font-mono font-extrabold ${
                                market.hitRate >= 0.9
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : market.hitRate >= 0.75
                                  ? "bg-amber-500/15 text-amber-300"
                                  : "bg-slate-500/15 text-slate-300"
                              }`}
                            >
                              {pct(market.hitRate)}
                            </span>
                            {typeof market.confidenceScore === "number" && (
                              <span
                                title={confidenceTooltip(market)}
                                className={`inline-flex items-baseline gap-1 rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${confidenceScoreTone(market.confidenceScore)}`}
                              >
                                <span className="text-[8px] uppercase tracking-wider opacity-70">
                                  conf
                                </span>
                                {market.confidenceScore}
                              </span>
                            )}
                          </div>
                        </td>

                        {/* Confidence */}
                        <td className="px-3 py-3 text-center">
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider ${CONFIDENCE_PILL[market.confidence]}`}
                          >
                            {market.confidence}
                          </span>
                        </td>

                        {/* Outcome */}
                        <td className="px-3 py-3 text-center">
                          <span
                            className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider ${OUTCOME_PILL[outcome] ?? OUTCOME_PILL.PENDING}`}
                          >
                            {outcome}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* ── Sticky footer: Back button ── */}
        <div className="shrink-0 border-t border-white/[0.07] bg-slate-900/80 px-4 py-3 sm:px-6 sm:py-4">
          <div className="flex items-center justify-between gap-4">
            <p className="hidden text-[11px] text-slate-500 sm:block">
              Press <kbd className="rounded border border-white/10 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px]">Esc</kbd> to close
            </p>
            <button
              type="button"
              onClick={handleClose}
              className={`${NAV_PILL_PREMIUM} bg-gradient-to-br from-[#F59E0B] to-[#FF8C00] px-5 py-2.5 text-sm font-bold text-white shadow-[0_0_25px_-8px_rgba(245,158,11,0.55)] hover:brightness-110`}
            >
              ← Back to Fixture Cards
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
