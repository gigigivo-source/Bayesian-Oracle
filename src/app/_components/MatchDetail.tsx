"use client";

import { useEffect, useMemo, useState, useCallback, useRef } from "react";
import type {
  DeepStatsField,
  DeepStatsFieldProvenance,
  DeepStatsVector,
  EngineResult,
  Market,
} from "@/lib/engine/types";
import type { FixtureLite, MatchSummary, TeamForm } from "@/lib/espn";
import { isProvisionalPick } from "@/lib/engine/degradation";
import type { BookmakerOdds } from "@/lib/engine/value";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import {
  ConfidenceBar,
  formatUtcDateTime,
  formatUtcTime,
  GradeBadge,
  MarketTable,
  Section,
  TeamBadge,
} from "./ui";
import { EventIcon, IconTrophy, OutcomeBadge } from "./Icons";
import { CHIP, CHIP_OFF, CHIP_ON_AMBER, CHIP_ON_EMERALD, CHIP_ON_ROSE, OUTLINE_NEUTRAL } from "./design";

function formatFixtureScore(fx: FixtureLite): string {
  if (fx.state === "pre") return "VS";
  const homeScore = parseNonNegativeIntegerScore(fx.home.score);
  const awayScore = parseNonNegativeIntegerScore(fx.away.score);
  if (homeScore !== null && awayScore !== null) return `${homeScore} - ${awayScore}`;
  return fx.state === "in" ? "LIVE" : "Score unavailable";
}

function getActualStat(
  marketName: string,
  fx: FixtureLite,
  bs?: Record<string, number> | null
): string | null {
  const hScore = parseNonNegativeIntegerScore(fx.home.score);
  const aScore = parseNonNegativeIntegerScore(fx.away.score);
  if (fx.state !== "post" || hScore === null || aScore === null) return null;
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

function factorBarColor(v: number): string {
  if (v >= 0.85) return "bg-emerald-400";
  if (v >= 0.70) return "bg-amber-400";
  if (v >= 0.55) return "bg-cyan-400";
  return "bg-rose-400";
}

function RankEVaultStatusView({ market }: { market: Market }) {
  const status = market.rankEStatus;
  if (!status) return null;

  return (
    <div
      role="status"
      className={`rounded-md border p-2 text-[11px] font-mono ${status.qualified
        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
        : "border-amber-500/40 bg-amber-500/10 text-amber-200"}`}
    >
      <div className="font-bold">
        {status.qualified
          ? `VAULT QUALIFIED · ${status.passedGates}/${status.totalGates} GATES`
          : `PROVISIONAL VAULT CANDIDATE · ${status.passedGates}/${status.totalGates} GATES`}
      </div>
      {status.unanimousTop1 === "UNKNOWN" ? (
        <div className="mt-1 font-bold text-amber-200">
          Unanimous Rank A–D Top 1: UNKNOWN — A–D evidence is missing; not counted as passed.
        </div>
      ) : null}
      {status.failedGates.length > 0 ? (
        <>
          <div className="mt-1 text-slate-300">Not passed: {status.failedGates.join(" · ")}</div>
          <div className="mt-1 text-slate-400">Informational only—not a Vault-qualified bet; outcomes are not guaranteed.</div>
        </>
      ) : (
        <div className="mt-1 text-slate-300">Passed the Vault rules; this is not a guarantee of a winning outcome.</div>
      )}
    </div>
  );
}

function ProvisionalDegradationView({ market }: { market: Market }) {
  if (!isProvisionalPick(market)) return null;

  return (
    <div
      role="status"
      data-testid="provisional-degradation"
      className="rounded-md border border-amber-500/50 bg-amber-500/10 p-2 text-[11px] font-mono text-amber-200"
    >
      <div className="font-bold">⚠ PROVISIONAL · STATISTICAL FALLBACK</div>
      <div className="mt-1 text-slate-300">
        {market.degradationReason ?? "Strict Vault integrity evidence was unavailable; existing statistical/calibration scores were reused."}
      </div>
      <div className="mt-1 text-slate-400">Informational only—not Vault-qualified; outcomes are not guaranteed.</div>
    </div>
  );
}

function RankingFactorsToggle({ market }: { market: Market }) {
  const [open, setOpen] = useState(false);
  const factors = market.factors;

  // Optional by design: picks without a factor breakdown render nothing.
  if (!factors || Object.keys(factors).length === 0) return null;

  const entries = Object.entries(factors).map(([name, value]) => ({
    name,
    value,
    unknownUnanimity:
      name === "Unanimous Rank A-D Top 1" &&
      market.rankEStatus?.unanimousTop1 === "UNKNOWN",
  }));
  const composite = market.compositeScore;
  const unanimityUnknown = market.rankEStatus?.unanimousTop1 === "UNKNOWN";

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
            <span>{"Unanimous Rank A-D Top 1" in factors
              ? "Rank E Vault Gate Status"
              : Object.keys(factors).length === 11
                ? "11-Factor Classic Breakdown"
                : "12-Factor Ranking Breakdown"}</span>
            {composite !== undefined && (
              <span className="text-amber-300 font-bold">
                Composite: {(composite * 100).toFixed(0)}%
              </span>
            )}
          </div>
          <ul className="space-y-1.5">
            {entries.map(({ name, value, unknownUnanimity }) => (
              <li key={name} className="flex items-center gap-2 text-xs">
                <span className="w-44 shrink-0 truncate text-slate-300 font-mono">{name}</span>
                <span className="flex-1 h-2 rounded-full bg-slate-800 overflow-hidden">
                  <span
                    className={`block h-full rounded-full ${unknownUnanimity ? "bg-amber-400" : factorBarColor(value)}`}
                    style={{ width: `${unknownUnanimity ? 0 : Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }}
                  />
                </span>
                <span className="w-16 shrink-0 text-right font-mono font-bold text-slate-200">
                  {unknownUnanimity ? "UNKNOWN" : `${(value * 100).toFixed(0)}%`}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[10px] text-slate-500 font-mono">
            {"Unanimous Rank A-D Top 1" in factors
              ? unanimityUnknown
                ? "Unanimous Rank A-D Top 1 is UNKNOWN because A–D evidence is missing; its numeric factor is 0, not a pass."
                : "Every gate is shown separately. Provisional candidates have not passed all Vault qualification rules."
              : "Unavailable factors are excluded and their weight redistributed — real data only."}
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
  winner: PredictedWinnerLabel;
  winnerProbability: number;
  scoreline: string;
  scorelineProbability: number;
  dataQuality: PredictionDataQuality;
};

function formatProbPct(prob: number): string {
  if (!Number.isFinite(prob)) return "—";
  return `${(Math.min(1, Math.max(0, prob)) * 100).toFixed(1)}%`;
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

  let scoreline = "1-1";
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
  if (scorelineProbability <= 0) return null;

  return {
    winner,
    winnerProbability,
    scoreline,
    scorelineProbability,
    dataQuality: result.dataQuality ?? (result.match?.fallbackMode ? "Synthetic" : "Mixed"),
  };
}

function resolveMonteCarloPrediction(
  result: EnrichedEngineResult,
  fixture: FixtureLite,
): MonteCarloPrediction | null {
  const availability = result.deepStats?.provenance?.status;
  if (availability === "no-data" || availability === "pending" || result.dataQuality === "Synthetic") {
    return null;
  }
  const nested = result.monteCarlo;
  if (
    nested &&
    (nested.winner === "Home Win" || nested.winner === "Draw" || nested.winner === "Away Win") &&
    typeof nested.winnerProbability === "number" &&
    typeof nested.scoreline === "string" &&
    /^\d+-\d+$/.test(nested.scoreline) &&
    typeof nested.scorelineProbability === "number"
  ) {
    return nested;
  }

  if (
    (result.winningTeam === "Home Win" || result.winningTeam === "Draw" || result.winningTeam === "Away Win") &&
    typeof result.winningTeamProbability === "number" &&
    typeof result.expectedScoreline === "string" &&
    /^\d+-\d+$/.test(result.expectedScoreline) &&
    typeof result.expectedScorelineProbability === "number"
  ) {
    return {
      winner: result.winningTeam,
      winnerProbability: result.winningTeamProbability,
      scoreline: result.expectedScoreline,
      scorelineProbability: result.expectedScorelineProbability,
      dataQuality: result.dataQuality ?? (result.match?.fallbackMode ? "Synthetic" : "Mixed"),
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
  const provenance = result.deepStats?.provenance;
  const criteriaReady = Boolean(
    criteria.available &&
      criteria.winner &&
      criteria.scoreline &&
      criteria.winnerProbability !== null &&
      criteria.scorelineProbability !== null,
  );
  if (!monteCarlo && !criteriaReady) {
    if (provenance?.status !== "no-data" && provenance?.status !== "pending") return null;
    const pending = provenance.status === "pending";
    const partialRankOnly = Boolean(
      provenance.hasUsableEvidence && !provenance.advancedEvidence.qualified,
    );
    const qualifiedLookupPending = Boolean(
      pending && provenance.hasUsableEvidence && provenance.advancedEvidence.qualified,
    );
    return (
      <div className="mb-4 overflow-hidden rounded-xl border border-amber-400/30 bg-gradient-to-r from-slate-900/90 via-slate-900/70 to-amber-950/30 shadow-lg shadow-black/30 backdrop-blur-xl">
        <div className="h-px bg-gradient-to-r from-transparent via-amber-400/60 to-transparent" />
        <div className="flex items-center justify-between gap-2 px-4 pt-3">
          <span className="font-mono text-[10px] font-bold uppercase tracking-widest text-amber-300/80">
            MODEL PREDICTION
          </span>
          <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-amber-200">
            {pending ? "PENDING" : "N/A"}
          </span>
        </div>
        <div className="m-3 rounded-lg border border-slate-700/70 bg-slate-950/35 p-4 text-center">
          <div className="font-semibold text-slate-300">
            {qualifiedLookupPending
              ? "Advanced evidence already meets the betting threshold; qualified picks remain available while providers continue checking."
              : partialRankOnly
                ? "Any ranking supported by partial evidence is shown separately as Rank-Only; no betting-qualified Top Picks are shown."
                : pending
                  ? "Source-backed data is still being checked; predictions are withheld. This view will retry automatically while open."
                  : "No usable source-backed data; predictions are withheld."}
          </div>
          <div className="mt-1 font-mono text-[10px] leading-relaxed text-slate-500">
            {provenance.reason ?? "Refresh after the eligible data-source search completes."}
          </div>
        </div>
      </div>
    );
  }

  // A passing evidence gate owns the badge. Unknown/legacy results default to
  // Mixed rather than being upgraded to Real from numeric completeness alone.
  const badgeQuality: PredictionDataQuality = criteriaReady
    ? (criteria.dataQuality ?? "Mixed")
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
        <div className="flex items-center gap-1.5">
          {provenance?.status === "pending" ? (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-amber-200">
              PROVIDERS PENDING
            </span>
          ) : null}
          <span
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider ${dataQualityBadgeClass(badgeQuality)}`}
            title={qualityTitle}
          >
            {badgeQuality}
          </span>
        </div>
      </div>

      <section className="border-b border-amber-300/15 px-1 pb-1" aria-labelledby="top10-criteria-heading">
        <div className="px-3 pt-3 font-mono text-[10px] font-bold uppercase tracking-widest text-amber-300">
          <span id="top10-criteria-heading">TOP 10 CRITERIA</span>
        </div>
        {criteria.available &&
        criteria.winner &&
        criteria.scoreline &&
        criteria.winnerProbability !== null &&
        criteria.scorelineProbability !== null ? (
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
            <div className="font-semibold text-slate-300">
              {criteria.dataQuality !== null && criteria.dataQuality !== "Real"
                ? "Top-10 criteria withheld — source evidence is below the reliability threshold."
                : "No Top-10 criteria prediction passed the selector gates."}
            </div>
            <div className="mt-1 font-mono text-[10px] leading-relaxed text-slate-400">
              {criteria.reason ?? "The Top 10 gates did not produce a reliable outcome."}
            </div>
            {criteria.dataQuality !== null && criteria.dataQuality !== "Real" ? (
              <div className="mt-2 text-[10px] leading-relaxed text-slate-500">
                Expected-goals λ values in the stats panel are model forecasts, not provider-reported xG. Use Refresh All to retry the provider lookup; missing source data will not be inferred.
              </div>
            ) : null}
            {monteCarlo ? (
              <div className="mt-2 text-[10px] leading-relaxed text-cyan-200/80">
                Monte Carlo below is a separate {monteCarlo.dataQuality.toLowerCase()} model estimate, not a source-qualified Top-10 recommendation.
              </div>
            ) : null}
          </div>
        )}
      </section>

      {monteCarlo ? (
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

function RankOnlyMarketsPanel({
  markets,
  pending,
}: {
  markets: Market[];
  pending: boolean;
}) {
  if (markets.length === 0) return null;
  const hasProvisionalFallback = markets.some(isProvisionalPick);

  return (
    <Section
      title={hasProvisionalFallback
        ? pending
          ? "PROVISIONAL STATISTICAL FALLBACK — PROVIDER LOOKUP PENDING"
          : "PROVISIONAL STATISTICAL FALLBACK — RANK-ONLY"
        : pending
          ? "RANK-ONLY CANDIDATES — PROVIDER LOOKUP PENDING"
          : "RANK-ONLY CANDIDATES — LOW CONFIDENCE"}
      subtitle={hasProvisionalFallback
        ? "The strict Vault integrity filter returned zero candidates. Existing statistical/calibration picks are informational only."
        : "Partial source-backed evidence only. These are informational rankings, not betting-qualified Top Picks."}
    >
      <div data-testid="rank-only-candidates" role="region" aria-label="Rank-only candidates">
        <p className="mb-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs leading-relaxed text-amber-100/90">
          Not betting-qualified. Excluded from Top Picks, value bets, and performance tracking.
          {pending ? " Eligible provider lookups are still pending; this view retries automatically while open, so the order may change." : " The advanced-source evidence threshold was not met."}
        </p>
        <ol className="space-y-2">
          {markets.slice(0, 10).map((market, index) => (
            <li key={market.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2.5">
              <div className="flex min-w-0 items-center gap-3">
                <span className="font-mono text-xs font-bold text-amber-300">RANK {index + 1}</span>
                <div className="min-w-0">
                  <div className="font-semibold text-slate-100">{market.name}</div>
                  <div className="text-xs text-slate-400">{market.family} · {market.selection}</div>
                  {market.rankEStatus ? (
                    <div className="mt-2"><RankEVaultStatusView market={market} /></div>
                  ) : null}
                  {isProvisionalPick(market) ? (
                    <div className="mt-2"><ProvisionalDegradationView market={market} /></div>
                  ) : null}
                </div>
              </div>
              <div className="text-right font-mono text-xs text-slate-300">
                <div>Model estimate: {Number.isFinite(market.hitRate) ? `${(market.hitRate * 100).toFixed(1)}%` : "—"}</div>
                <div className="text-slate-500">Not an empirical hit rate</div>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </Section>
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

type RankingMode = 'A' | 'B' | 'C' | 'D' | 'E';
const RANKING_MODE_KEYS: readonly RankingMode[] = ["A", "B", "C", "D", "E"];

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
interface MatchAllRankingsResponse {
  fixture: FixtureLite;
  summary: MatchSummary | null;
  bookOdds: BookmakerOdds | null;
  multiBookOdds: Array<{ bookmaker: string; homeOdds: number; drawOdds: number; awayOdds: number }>;
  rankings: Record<RankingMode, RankingPayload>;
  /** Server served the immutable pre-match snapshot instead of a live run. */
  frozen?: boolean;
  /** ISO timestamp of the newest pre-match record behind the frozen view. */
  frozenCapturedAt?: string | null;
}

// ─── In-memory cache (per-eventId, 30-minute TTL) ────────────────────────────

const RANKINGS_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const PENDING_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000] as const;

/** One cached entry — shared fields + every mode's prediction payload. */
interface CachedRankings {
  fixture: FixtureLite;
  summary: MatchSummary | null;
  bookOdds: BookmakerOdds | null;
  multiBookOdds: MatchAllRankingsResponse["multiBookOdds"];
  rankings: Record<RankingMode, RankingPayload>;
  /** Epoch ms when this entry was last (re)hydrated from the API. */
  timestamp: number;
  /**
   * True when the server answered from the immutable pre-match snapshot.
   * Frozen entries never retry for pending providers (the stored forecast
   * cannot change) and are never invalidated by the pending-source guard.
   */
  frozen: boolean;
  frozenCapturedAt: string | null;
}

interface StoredVerificationResponse {
  eventId: string;
  rankingMode: RankingMode;
  total: number;
  hits: number;
  misses: number;
  pending: number;
  unresolved: number;
  push: number;
  void: number;
  accuracy: number;
  status: "final" | "provisional" | "pending";
  early: boolean;
  provisional: boolean;
  actualResultStatus?: string;
  picks: Array<{ name: string; selection: string; outcome: string; early: boolean }>;
}

interface VerificationRequestState {
  key: string;
  status: "loading" | "success" | "error";
  data: StoredVerificationResponse | null;
  error: string | null;
}

/** A source lookup can remain pending even when a partial ranking is otherwise usable. */
function rankingsHavePendingSources(rankings: CachedRankings["rankings"]): boolean {
  return Object.values(rankings).some(({ prediction }) => {
    const provenance = prediction.deepStats?.provenance;
    return provenance?.status === "pending" ||
      provenance?.statsLookup?.status === "deferred" ||
      provenance?.teamProfileLookup?.status === "deferred";
  });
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
  // A frozen entry is immutable server-side, so a deferred/pending provider
  // note inside it must not bust the cache or trigger refetch loops.
  if ((!entry.frozen && rankingsHavePendingSources(entry.rankings)) || Date.now() - entry.timestamp > RANKINGS_CACHE_TTL_MS) {
    rankingsCache.delete(eventId);
    return null;
  }
  return entry;
}

function setCachedRankings(entry: CachedRankings): void {
  if (!entry.frozen && rankingsHavePendingSources(entry.rankings)) {
    rankingsCache.delete(entry.fixture.id);
    return;
  }
  rankingsCache.set(entry.fixture.id, entry);
}

export function MatchDetail({ fixture, onClose }: { fixture: FixtureLite; onClose: () => void }) {
  // Selected ranking mode — A–D are the base scores; E is the Vault candidate shortlist.
  // The default is deterministic for SSR/first paint; localStorage is read only
  // after mount so it can never change the hydrating markup.
  const [selectedMode, setSelectedMode] = useState<RankingMode>("B");
  const [modeHydrated, setModeHydrated] = useState(false);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem("rankingMode");
      if (stored === "A" || stored === "B" || stored === "C" || stored === "D" || stored === "E") {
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
  // render-time lazy initializer. Once hydrated, all five pill chips switch
  // between modes INSTANTLY without any network call.
  const [cached, setCached] = useState<CachedRankings | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [dataSource, setDataSource] = useState<"cache" | "api">("api");
  const pendingRetryAttemptRef = useRef(0);
  const pendingRetryFixtureIdRef = useRef(fixture.id);

  const [familyFilter, setFamilyFilter] = useState("ALL");
  const [showJson, setShowJson] = useState(false);
  /**
   * Chip-only view for the Consecutive Goals markets: when active, the Top-10
   * section is replaced by the 3 Consecutive Goals markets (scores, hit rates
   * and explanations). These markets are scored by the engine exactly like all
   * others but are never ranked into top1/top3/top5/top10 — this chip is their
   * dedicated access point.
   */
  const [consecutiveView, setConsecutiveView] = useState(false);

  /**
   * Load (or re-load) the rankings payload for the current fixture. Uses the
   * in-memory cache if it is fresh; otherwise issues a single `?ranking=all`
   * request and stores the result.
   */
  const loadRankings = useCallback((fx: FixtureLite, forceRefresh = false) => {
    if (pendingRetryFixtureIdRef.current !== fx.id) {
      pendingRetryFixtureIdRef.current = fx.id;
      pendingRetryAttemptRef.current = 0;
    }
    if (forceRefresh) pendingRetryAttemptRef.current = 0;

    const existing = forceRefresh ? null : getCachedRankings(fx.id);
    if (existing) {
      pendingRetryAttemptRef.current = 0;
      setCached(existing);
      setLoading(false);
      setError(null);
      setDataSource("cache");
      return;
    }

    setLoading(true);
    setError(null);
    const refreshQuery = forceRefresh ? "&refresh=1" : "";
    fetch(`/api/match?ranking=all${refreshQuery}`, {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fixture: fx }),
    })
      .then((r) => r.json())
      .then((d: MatchAllRankingsResponse & { error?: string }) => {
        if (d.error || !d.rankings) {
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
          timestamp: Date.now(),
          frozen: d.frozen === true,
          frozenCapturedAt: d.frozenCapturedAt ?? null,
        };
        if (entry.frozen || !rankingsHavePendingSources(entry.rankings)) pendingRetryAttemptRef.current = 0;
        setCachedRankings(entry);
        setCached(entry);
        setDataSource("api");
        setLoading(false);
      })
      .catch(() => {
        setError("Failed to reach oracle.");
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadRankings(fixture);
  }, [fixture, loadRankings]);

  useEffect(() => {
    if (
      loading ||
      !cached ||
      cached.fixture.id !== fixture.id ||
      // Frozen pre-match data can never change — never retry-refresh it.
      cached.frozen ||
      !rankingsHavePendingSources(cached.rankings)
    ) {
      return;
    }

    const retryIndex = Math.min(pendingRetryAttemptRef.current, PENDING_RETRY_DELAYS_MS.length - 1);
    const retryTimer = setTimeout(() => {
      pendingRetryAttemptRef.current += 1;
      loadRankings(fixture);
    }, PENDING_RETRY_DELAYS_MS[retryIndex]);

    return () => clearTimeout(retryTimer);
  }, [cached, fixture, loading, loadRankings]);

  // Derived view for the currently-selected ranking mode — purely client-side.
  const activePayload: RankingPayload | null = cached?.rankings[selectedMode] ?? null;
  const result = activePayload?.prediction ?? null;
  const summary = cached?.summary ?? null;
  const bookmakerOdds = cached?.bookOdds ?? summary?.odds ?? fixture.odds ?? null;
  const multiBookOdds = cached?.multiBookOdds ?? [];
  const valueBets = activePayload?.valueBets ?? [];
  const boxscore = activePayload?.boxscore ?? null;
  const hasValidFixtureScore =
    parseNonNegativeIntegerScore(fixture.home.score) !== null &&
    parseNonNegativeIntegerScore(fixture.away.score) !== null;
  const hasFinalFixtureScore = fixture.state === "post" && hasValidFixtureScore;
  // Early proofs are useful while a match is live too; never infer a score
  // for a pre-match fixture just to enable the read-only verification view.
  const hasVerificationScore = (fixture.state === "in" || fixture.state === "post") && hasValidFixtureScore;

  const verificationKey = `${fixture.id}:${selectedMode}`;
  const [verificationRequest, setVerificationRequest] = useState<VerificationRequestState | null>(null);
  const verificationAbortRef = useRef<AbortController | null>(null);
  const currentVerificationRequest = verificationRequest?.key === verificationKey
    ? verificationRequest
    : null;
  const verificationStatus = currentVerificationRequest?.status ?? "idle";
  const verificationData = currentVerificationRequest?.status === "success"
    ? currentVerificationRequest.data
    : null;
  const verificationError = currentVerificationRequest?.status === "error"
    ? currentVerificationRequest.error
    : null;
  const verificationSummary = verificationData
    ? `${verificationData.status === "provisional" ? "Provisional — " : verificationData.status === "final" ? "Verified — " : "Stored — "}${verificationData.total} picks: ${verificationData.hits} HIT / ${verificationData.misses} MISS / ${verificationData.unresolved} unresolved`
    : null;

  const verifyStoredPicks = useCallback(async () => {
    const key = verificationKey;
    verificationAbortRef.current?.abort();
    const controller = new AbortController();
    verificationAbortRef.current = controller;
    setVerificationRequest({ key, status: "loading", data: null, error: null });
    try {
      const response = await fetch(
        `/api/match/verification?eventId=${encodeURIComponent(fixture.id)}&rankingMode=${selectedMode}`,
        { cache: "no-store", credentials: "same-origin", signal: controller.signal },
      );
      const payload = await response.json() as StoredVerificationResponse & { error?: string };
      if (controller.signal.aborted) return;
      if (!response.ok) {
        let message = payload.error ?? "Verification failed; settlement may still be running. Retry.";
        if (response.status === 401 || response.status === 403) {
          message = "Verification unavailable: operator authentication required.";
        } else if (response.status === 409) {
          message = "The verification row changed; reload and retry.";
        } else if (response.status === 404) {
          message = payload.error ?? "No stored verification row for this event and mode.";
        }
        throw new Error(message);
      }
      if (payload.error) throw new Error(payload.error);
      setVerificationRequest({ key, status: "success", data: payload, error: null });
    } catch (error) {
      if (controller.signal.aborted) return;
      setVerificationRequest({
        key,
        status: "error",
        data: null,
        error: error instanceof TypeError
          ? "Verification unavailable: network request failed. Check your connection and retry."
          : error instanceof Error
            ? error.message
            : "Verification failed; settlement may still be running. Retry.",
      });
    }
  }, [fixture.id, selectedMode, verificationKey]);

  useEffect(() => {
    return () => verificationAbortRef.current?.abort();
  }, [fixture.id, selectedMode]);

  const families = useMemo(() => (result ? Object.keys(result.familyCounts).sort() : []), [result]);
  const registry: Market[] = useMemo(() => {
    if (!result) return [];
    const list = familyFilter === "ALL" ? result.markets : result.markets.filter((m) => m.family === familyFilter);
    return [...list].sort((a, b) => b.hitRate - a.hitRate);
  }, [result, familyFilter]);

  /** The 3 chip-only Consecutive Goals markets (scored, but never ranked). */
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

        {/* Five ranking-mode pill chips (always visible, instant switching) */}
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
            description="Classic 11-factor calibration; statistical fallback is flagged when Vault evidence is missing"
            active={selectedMode === 'A'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="B"
            label="12-Factor B"
            description="Balanced 12-factor; statistical fallback is flagged when Vault evidence is missing"
            active={selectedMode === 'B'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="C"
            label="Hybrid C"
            description="Hybrid (A + B averaged); statistical fallback is flagged when Vault evidence is missing"
            active={selectedMode === 'C'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="D"
            label="Consensus D"
            description="Consensus — agreement across strict qualified systems only; statistical fallback is flagged when Vault evidence is missing"
            active={selectedMode === 'D'}
            onSelect={setSelectedMode}
          />
          <RankingChip
            mode="E"
            label="Vault E"
            description="Vault shortlist of up to three; original qualification gates are preserved and provisional picks disclose failures"
            active={selectedMode === 'E'}
            onSelect={setSelectedMode}
          />
          <button
            type="button"
            onClick={() => loadRankings(fixture, true)}
            title="Re-run provider stats; bypass the stats-result and team-profile caches"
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
                {formatFixtureScore(fixture)}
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
                { id: "sec-lineups", label: "Lineups & H2H" },
                { id: "sec-registry", label: `Full Registry (${result.totalMarkets})` },
              ].map((s) => (
                <button
                  key={s.id}
                  onClick={() => scrollToSection(s.id)}
                  className={`${CHIP} ${CHIP_OFF} px-3 py-1 text-xs font-medium hover:text-amber-200`}
                >
                  {s.label}
                </button>
              ))}
              {/* Dedicated chip for the chip-only Consecutive Goals markets —
                  scored by every engine factor but never ranked into the Top 10. */}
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
              {hasVerificationScore && (
                <button
                  onClick={() => {
                    scrollToSection("sec-verified");
                    if (verificationStatus !== "loading") void verifyStoredPicks();
                  }}
                  disabled={verificationStatus === "loading"}
                  className={`${CHIP} ${CHIP_ON_EMERALD} ${verificationStatus === "loading" ? "" : "animate-pulse"} px-3 py-1 text-xs disabled:opacity-60`}
                >
                  {verificationStatus === "loading"
                    ? "Verifying…"
                    : fixture.state === "in" ? "Live Stored Verification" : "Post-Match Verification"}
                </button>
              )}
            </div>
          ) : null}
        </div>

        {/* Immutable pre-match snapshot banner — finished matches are read-only */}
        {cached?.frozen && !loading && !error ? (
          <div className="mb-4 rounded-lg border border-sky-500/40 bg-sky-500/10 px-4 py-3 text-xs font-mono leading-relaxed text-sky-100">
            <span className="font-bold">🧊 IMMUTABLE PRE-MATCH SNAPSHOT</span> — this match displays the
            exact forecast and stats saved before kickoff. Live recalculation is disabled so the view can
            never differ from the pre-match prediction.
            {cached.frozenCapturedAt ? ` Captured ${formatUtcDateTime(cached.frozenCapturedAt)}.` : ""}
          </div>
        ) : null}

        {/* Stored verification status — always has a real scroll target. */}
        {hasVerificationScore ? (
          <Section
            id="sec-verified"
            title="STORED PICK VERIFICATION"
            subtitle="Read-only counts from the stored pre-match performance projection"
          >
            <div
              data-testid="stored-verification"
              role="status"
              aria-live="polite"
              className="rounded-lg border border-slate-700 bg-slate-900/70 p-4 text-sm"
            >
              {verificationStatus === "loading" ? (
                <p className="font-mono text-amber-200">Checking stored verification…</p>
              ) : verificationStatus === "error" ? (
                <div className="space-y-3">
                  <p className="text-rose-300">{verificationError ?? "Verification failed; retry."}</p>
                  <button
                    type="button"
                    onClick={() => void verifyStoredPicks()}
                    className={`${OUTLINE_NEUTRAL} px-3 py-1 text-xs`}
                  >
                    Retry verification
                  </button>
                </div>
              ) : verificationData && verificationSummary ? (
                <div className="space-y-2">
                  <p className="font-mono font-bold text-emerald-300">{verificationSummary}</p>
                  <p className="text-xs text-slate-300">
                    {verificationData.hits + verificationData.misses > 0
                      ? `Accuracy: ${(verificationData.accuracy * 100).toFixed(0)}% across HIT/MISS picks.`
                      : "No HIT/MISS picks yet; accuracy is not available."}
                  </p>
                  {verificationData.status === "provisional" ? (
                    <p className="text-xs text-amber-200">
                      Live mathematical proofs are provisional until the final settlement sweep.
                    </p>
                  ) : null}
                  {verificationData.unresolved > 0 ? (
                    <p className="text-xs text-slate-400">{verificationData.unresolved} pick(s) remain explicitly pending.</p>
                  ) : null}
                  {verificationData.push + verificationData.void > 0 ? (
                    <p className="text-xs text-slate-400">
                      Refund outcomes: {verificationData.push} PUSH / {verificationData.void} VOID.
                    </p>
                  ) : null}
                </div>
              ) : (
                <p className="text-slate-300">
                  Stored verification has not been checked yet. Select the verification button to load it.
                </p>
              )}
            </div>
          </Section>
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
            {hasFinalFixtureScore && result.evaluatedCount && result.evaluatedCount > 0 ? (
              <div className="rounded-xl border border-emerald-500/40 bg-gradient-to-r from-emerald-950/60 via-slate-900 to-emerald-950/60 p-5 shadow-2xl">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h3 className="text-lg font-extrabold text-emerald-300 font-mono">
                      POST-MATCH ORACLE VERIFICATION: {result.hitCount}/{result.evaluatedCount} HIT ({((result.hitCount! / result.evaluatedCount!) * 100).toFixed(0)}% ACCURACY)
                    </h3>
                    <p className="text-xs text-slate-300 mt-1 font-mono">
                      Final Score: {fixture.home.name} {formatFixtureScore(fixture)} {fixture.away.name}. Evaluated against Bayesian Top 10 Picks.
                    </p>
                  </div>
                  <div className="rounded-lg bg-emerald-500/20 border border-emerald-500/40 px-4 py-2 font-mono text-center">
                    <div className="text-2xl font-extrabold text-emerald-300">
                      {result.hitCount}/{result.evaluatedCount}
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
                subtitle="Provider-attributed observations are distinguished from model forecasts and market-derived values"
              >
                <DeepStatsDashboard
                  stats={result.deepStats}
                  homeName={fixture.home.name}
                  awayName={fixture.away.name}
                />
              </Section>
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
              <Section
                title="Live Bookmaker Feed"
                subtitle={bookmakerOdds?.provider ?? (bookmakerOdds
                  ? "Bookmaker odds"
                  : multiBookOdds.length > 0
                    ? "The Odds API · decimal prices"
                    : "No bookmaker quote returned")}
              >
                {bookmakerOdds ? (
                  <OddsView odds={bookmakerOdds} home={fixture.home.abbrev} away={fixture.away.abbrev} />
                ) : multiBookOdds.length > 0 ? (
                  <MultiBookOddsView quotes={multiBookOdds} home={fixture.home.abbrev} away={fixture.away.abbrev} />
                ) : (
                  <p className="text-sm text-slate-500">No bookmaker odds were returned for this fixture.</p>
                )}
              </Section>
              <FormPanel title={fixture.home.name} form={summary?.homeForm ?? null} />
              <FormPanel title={fixture.away.name} form={summary?.awayForm ?? null} />
            </div>

            {/* Top Pick — SAFEST LOCK (modes A–D) · Vault (mode E) */}
            {selectedMode === "E" && result.top1[0] ? (
              <Section
                id="sec-top-pick"
                title={result.top1[0].rankEStatus?.qualified ? "VAULT-QUALIFIED TOP PICK" : "PROVISIONAL VAULT TOP PICK"}
                subtitle={`Rank E shortlist · ${result.top10.filter((pick) => pick.rankEStatus?.qualified).length} of ${result.top10.length} passed all Vault gates`}
              >
                <div className="rounded-lg border border-amber-400/40 bg-amber-400/10 p-5 shadow-inner">
                  <div className="flex flex-wrap items-center gap-3">
                    <GradeBadge grade={result.top1[0].grade} />
                    <span className="text-xl font-bold text-amber-200">{result.top1[0].name}</span>
                    <span className="rounded bg-emerald-500/20 px-2.5 py-1 text-xs font-bold text-emerald-300 border border-emerald-500/30">
                      {result.top1[0].selection}
                    </span>
                  </div>
                  <div className="mt-3"><RankEVaultStatusView market={result.top1[0]} /></div>
                  <div className="mt-3">
                    <ConfidenceBar value={result.top1[0].hitRate} lower={result.top1[0].ciLower} upper={result.top1[0].ciUpper} />
                  </div>
                  <div className="mt-3 text-sm text-slate-300 flex flex-wrap gap-4 font-mono">
                    <span>Model Fair Odds (Point Estimate): <strong className="text-amber-300">{result.top1[0].fairOdds?.toFixed(2) ?? "—"}</strong></span>
                    <span>Empirical quality grade: <strong className="text-slate-100">{result.top1[0].grade === "UNRATED" ? "Not rated" : result.top1[0].grade}</strong></span>
                    <span>Empirical confidence interval: <strong className="text-slate-100">{result.top1[0].uncertaintyStatus === "empirical" ? "Available" : "Not available"}</strong></span>
                  </div>
                </div>
              </Section>
            ) : selectedMode !== "E" && result.lock ? (
              <Section
                id="sec-top-pick"
                title={`SAFEST LOCK · calibrated ${result.lock.calibrated.toFixed(2)}`}
                subtitle={`Data Completeness ${result.match.dataCompletenessScore}% · robust worst-case Top Pick (margin of safety) — the Top 10 below stays pure hit-rate`}
              >
                <div className="rounded-lg border border-emerald-400/40 bg-emerald-400/10 p-5 shadow-inner">
                  <div className="flex flex-wrap items-center gap-3">
                    <GradeBadge grade={result.lock.market.grade} />
                    <span className="text-xl font-bold text-emerald-100">{result.lock.market.name}</span>
                    <span className="rounded bg-emerald-500/20 px-2.5 py-1 text-xs font-bold text-emerald-300 border border-emerald-500/30">
                      {result.lock.market.selection}
                    </span>
                  </div>
                  <div className="mt-3">
                    <ConfidenceBar value={result.lock.market.hitRate} lower={result.lock.market.ciLower} upper={result.lock.market.ciUpper} />
                  </div>
                  {/* Margin of Safety — the lock's own metric: buffer in native
                      units, comparable in σ, stressed by the real λ band. */}
                  <div className="mt-3 grid grid-cols-1 gap-1.5 text-sm font-mono text-slate-300 sm:grid-cols-2">
                    <span>Margin of Safety: <strong className="text-emerald-300">{result.lock.buffer.toFixed(1)} {result.lock.unit} headroom</strong> (λ {result.lock.lambda.toFixed(2)} vs {result.lock.line.toFixed(1)} line)</span>
                    <span>Predictive σ: <strong className="text-emerald-300">{result.lock.sigma.toFixed(2)} {result.lock.unit}</strong> ({(result.lock.sigma > 0 ? result.lock.buffer / result.lock.sigma : 0).toFixed(1)}σ of headroom)</span>
                    <span>Worst-case p: <strong className="text-emerald-300">{result.lock.pWorst.toFixed(3)}</strong> {result.lock.band > 0 ? `at ±${Math.round(result.lock.band * 100)}% λ source-disagreement` : "· no source-disagreement recorded for this capture"}</span>
                    <span>Point-estimate p: <strong className="text-slate-100">{result.lock.pModel.toFixed(3)}</strong> · family model: <strong className="text-slate-100">{result.lock.model}</strong></span>
                  </div>
                  {result.lock.rank !== 1 ? (
                    <p className="mt-3 text-xs text-amber-200/90">
                      {result.lock.rank === null ? "Outside the Top 10" : `Listed #${result.lock.rank}`} — chosen on margin of safety (robust worst-case score, not raw hit rate).
                    </p>
                  ) : null}
                </div>
              </Section>
            ) : selectedMode !== "E" && result.top10.length > 0 ? (
              <Section
                id="sec-top-pick"
                title={result.top10.some(isProvisionalPick) ? "PROVISIONAL TOP PICK · NO SAFE LOCK" : "NO SAFE LOCK THIS MATCH"}
                subtitle={`Data Completeness ${result.match.dataCompletenessScore}% · ${result.qualifiedMarkets}/${result.totalMarkets} Markets Scanned`}
              >
                <div className="rounded-lg border border-slate-600 bg-slate-800/60 p-5 shadow-inner">
                  {result.top10.some(isProvisionalPick) ? (
                    <ProvisionalDegradationView market={result.top10[0]!} />
                  ) : (
                    <p className="text-sm text-slate-300">
                      No O/U market cleared the worst-case probability bar — the engine abstains rather than
                      forcing a weak pick into the crown slot. The Top 10 below is ranked by hit rate.
                    </p>
                  )}
                </div>
              </Section>
            ) : null}

            {/* Lambda Vector */}
            <Section title="CONDITIONAL λ VALUES (EXPECTED EVENT RATES)" subtitle="Grounded strictly in deep statistics & de-vigged market odds">
              <div className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4 font-mono">
                {Object.entries(result.lambdas).map(([k, v]) => (
                  <div key={k} className="rounded-md border border-slate-700 px-3 py-2">
                    <div className="text-[11px] text-slate-400">{k}</div>
                    <div className="text-base font-bold text-amber-300">{v}</div>
                  </div>
                ))}
              </div>
            </Section>

            {/* Ranking debug panel — always visible so modes can be compared without switching */}
            <RankingDebugPanel
              selectedMode={selectedMode}
              result={result}
              cached={cached}
              dataSource={dataSource}
            />

            {selectedMode === "E" && result.top10.length === 0 && !result.rankOnlyMarkets?.length ? (
              <Section
                id="sec-rank-e-empty"
                title="RANK E · VAULT SHORTLIST"
                subtitle="This empty state is reserved for cases where no eligible, verifiable market remains to screen."
              >
                <div role="status" className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-5 text-center">
                  <p className="font-mono text-lg font-black tracking-[0.18em] text-amber-200">
                    NO ELIGIBLE CANDIDATES
                  </p>
                  <p className="mt-2 text-sm text-slate-400">
                    Rank E found no non-rejected, verifiable market above its shared calibration floor after safety filters. When candidates exist, it shows up to three and reports which Vault gates each passed.
                  </p>
                </div>
              </Section>
            ) : null}

            {/* A partial-evidence ranking is a separate informational surface, never a Top Pick tier. */}
            {result.rankOnlyMarkets?.length ? (
              <RankOnlyMarketsPanel
                markets={result.rankOnlyMarkets}
                pending={Boolean(
                  result.deepStats?.provenance?.status === "pending" ||
                  result.deepStats?.provenance?.statsLookup?.status === "deferred" ||
                  result.deepStats?.provenance?.teamProfileLookup?.status === "deferred"
                )}
              />
            ) : (
              /* Top 10 — or the chip-only Consecutive Goals view (never ranked) */
              <Section
                id="sec-top-10"
                title={consecutiveView
                  ? "🎯 CONSECUTIVE GOALS MARKETS"
                  : selectedMode === "E"
                    ? "RANK E · VAULT SHORTLIST (UP TO 3)"
                    : "TOP 10 HIGHEST HIT RATE MARKETS"}
                subtitle={
                  consecutiveView
                    ? "3 goals in a row without opponent scoring in between — scored by every engine factor, but never ranked into the Top 10"
                    : selectedMode === "E"
                      ? "Original Vault gates still define qualification. If fewer than three pass, provisional candidates are shown with each failed gate disclosed."
                      : result.top10.some(isProvisionalPick)
                        ? "PROVISIONAL statistical fallback — the strict Vault integrity filter returned zero qualified candidates."
                        : "Every pick contains rationale: Why Qualified · Why Selected · Why Outcome is Possible"
                }
              >
                {!consecutiveView && !result.top10.some(isProvisionalPick) ? (
                  <Top10PredictionBanner result={result} fixture={fixture} />
                ) : null}
                <MarketTable
                  markets={consecutiveView ? consecutiveMarkets : result.top10}
                  showDeepExplanation={true}
                  renderPickFooter={(m) => (
                    <>
                      <ProvisionalDegradationView market={m} />
                      {selectedMode === "E" ? <RankEVaultStatusView market={m} /> : null}
                      <div className={selectedMode === "E" || isProvisionalPick(m) ? "mt-2" : undefined}>
                        <RankingFactorsToggle market={m} />
                      </div>
                    </>
                  )}
                />
              </Section>
            )}

            {/* VALUE BETS */}
            {valueBets && valueBets.length > 0 && fixture.state === "pre" && (
              <Section
                id="sec-value"
                title="VALUE BETS — Edge Over Bookmaker"
                subtitle={`Markets where oracle probability exceeds bookmaker implied probability`}
              >
                <div className="space-y-2">
                  {valueBets.filter(v => v.valueEdge > 0).slice(0, 8).map((v, i) => (
                    <div key={i} className="bg-slate-800 rounded-lg p-3 border border-emerald-500/20">
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                        <div>
                          <div className="text-sm font-bold text-white">{v.market.name}</div>
                          <span className="rounded bg-emerald-500/10 border border-emerald-500/20 px-2 py-0.5 text-xs font-mono font-bold text-emerald-300">
                            {v.market.selection}
                          </span>
                        </div>
                        <div className="text-right">
                          <div className="text-lg font-extrabold font-mono text-emerald-300">+{(v.valueEdge * 100).toFixed(1)}%</div>
                          <div className="text-[10px] text-slate-400">value edge</div>
                        </div>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">ORACLE</div>
                          <div className="font-mono font-bold text-amber-300">{(v.oracleProbability * 100).toFixed(1)}%</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">BOOK IMPLIED</div>
                          <div className="font-mono font-bold text-slate-300">{(v.bookImpliedProbability * 100).toFixed(1)}%</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">BOOK ODDS</div>
                          <div className="font-mono font-bold text-white">{v.bookDecimalOdds.toFixed(2)}</div>
                        </div>
                        <div className="bg-slate-800 rounded p-2">
                          <div className="text-[10px] text-slate-400 font-mono">KELLY STAKE</div>
                          <div className="font-mono font-bold text-cyan-300">{(v.kellyStake * 100).toFixed(1)}%</div>
                        </div>
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[10px] font-mono text-slate-400">
                        <span>Expected ROI: <strong className={v.expectedROI > 0 ? "text-emerald-300" : "text-rose-300"}>{v.expectedROI > 0 ? "+" : ""}{(v.expectedROI * 100).toFixed(1)}%</strong></span>
                        <span>{v.provider}</span>
                      </div>
                      {v.kellyStake > 0 && (
                        <div className="mt-2 bg-emerald-500/5 border border-emerald-500/20 rounded p-2 text-xs text-emerald-300 font-mono">
                          Bankroll $1000 → Recommended stake: <strong>${(v.kellyStake * 1000).toFixed(2)}</strong> at {v.bookDecimalOdds.toFixed(2)} odds → Potential return: <strong>${(v.kellyStake * 1000 * v.bookDecimalOdds).toFixed(2)}</strong>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </Section>
            )}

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
            {hasFinalFixtureScore && result.evaluatedCount && result.evaluatedCount > 0 ? (
              <Section
                id="sec-verified-detail"
                title="POST-MATCH TOP 10 VERIFICATION"
                subtitle={`Oracle predictions verified against real ESPN boxscore · Final Score: ${fixture.home.name} ${formatFixtureScore(fixture)} ${fixture.away.name}`}
              >
                <div className="bg-slate-800 rounded-lg p-4 mb-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-sm text-slate-300 font-mono">Accuracy Score</div>
                      <div className="text-3xl font-extrabold font-mono text-emerald-300">
                        {result.hitCount}/{result.evaluatedCount}
                        <span className="text-lg ml-2 text-emerald-400">
                          ({((result.hitCount! / result.evaluatedCount!) * 100).toFixed(0)}%)
                        </span>
                      </div>
                    </div>
                    <div className={`rounded-lg px-4 py-2 text-center font-mono text-sm font-bold ${
                      result.hitCount === result.evaluatedCount
                        ? "bg-emerald-500/20 border border-emerald-500/40 text-emerald-300"
                        : "bg-amber-500/20 border border-amber-500/40 text-amber-300"
                    }`}>
                      {result.hitCount === result.evaluatedCount ? "PERFECT" : "VERIFIED"}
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
                            <div className="text-[10px] text-slate-500">Hit Rate: {(m.hitRate * 100).toFixed(1)}%</div>
                          </div>
                          <div className="bg-slate-800 rounded-md p-2">
                            <div className="text-[10px] text-slate-500 font-mono uppercase">Line</div>
                            <div className="font-mono font-bold text-white text-sm">{!isNaN(line) ? line.toFixed(1) : "—"}</div>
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
                  All ({result.totalMarkets})
                </button>
                {families.map((f) => (
                  <button
                    key={f}
                    onClick={() => setFamilyFilter(f)}
                    className={`${CHIP} px-3 py-1 text-xs font-medium ${
                      familyFilter === f ? CHIP_ON_AMBER : CHIP_OFF
                    }`}
                  >
                    {f} ({result.familyCounts[f]})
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
              <Section title="REJECTED MARKETS" subtitle="Rejected by point-probability entropy or minimum data-completeness gate">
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
        ) : cached?.frozen ? (
          <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-6 text-sky-100">
            <div className="mb-2 font-mono text-sm font-bold text-sky-200">
              NO FROZEN FORECAST · RANKING MODE {selectedMode}
            </div>
            <p className="text-xs leading-relaxed text-sky-100/85">
              This match is past kickoff, so the engine will not be re-run with hindsight data. Pre-match
              snapshots exist for{" "}
              {RANKING_MODE_KEYS
                .filter((mode) => cached.rankings[mode])
                .map((mode) => MODE_LABEL[mode])
                .join(", ")}{" "}
              — switch ranking modes to view them. Capture the forecast before kickoff to track this mode.
            </p>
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
  E: "E (Vault)",
};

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
  const top1 = result.top1[0];
  const cachedAt = cached ? formatUtcTime(cached.timestamp) : null;
  const sourceLabel =
    dataSource === "cache" && cachedAt
      ? `Ranking payload: browser cache (cached at ${cachedAt})`
      : "Ranking payload: API response";

  const colClass: Record<RankingMode, string> = {
    A: "bg-amber-500/20 border-amber-400/40",
    B: "bg-teal-500/20 border-cyan-400/40",
    C: "bg-purple-500/20 border-indigo-400/40",
    D: "bg-gradient-to-br from-yellow-200/20 via-amber-400/15 to-white/10 border-yellow-200/50",
    E: "bg-emerald-500/20 border-emerald-400/40",
  };

  const top3 = (mode: RankingMode): string[] =>
    (cached?.rankings[mode]?.prediction.top10 ?? []).slice(0, 3).map(pickLabel);

  // All five modes returning byte-identical Top-10 lists means the qualified
  // market pool was too thin for the factor weights to separate them. Present
  // that honestly instead of showing five "different" ranks as independent
  // signals — the fingerprints below make the convergence verifiable.
  const top10Lists = RANKING_MODE_KEYS.map((mode) =>
    (cached?.rankings[mode]?.prediction.top10 ?? [])
      .map((pick) => `${pick.name}|${pick.selection}`),
  );
  const converged =
    top10Lists.every((list) => list.length > 0) &&
    top10Lists.every((list) => JSON.stringify(list) === JSON.stringify(top10Lists[0]));

  return (
    <div className="rounded-lg border border-slate-700 bg-slate-900/80 p-3 font-mono text-xs space-y-3">
      {converged ? (
        <div
          role="status"
          className="rounded-md border border-amber-400/50 bg-amber-500/10 px-3 py-2 text-[11px] font-bold uppercase tracking-wider text-amber-300"
        >
          ⚠ Modes converged — all five ranks returned the identical Top 10 for
          this fixture (thin data pool)
        </div>
      ) : null}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="font-bold text-slate-100">
          Ranking: {MODE_LABEL[selectedMode]}
        </span>
        <span className="text-amber-200">
          Top 1: {top1 ? pickLabel(top1) : "—"}
        </span>
        <span className="text-slate-300">
          Score: {top1?.compositeScore != null ? top1.compositeScore.toFixed(3) : "—"}
        </span>
        <span className="text-slate-400">{sourceLabel}</span>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {RANKING_MODE_KEYS.map((mode) => (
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
        {RANKING_MODE_KEYS.map((mode) => (
          <div key={`fp-${mode}`}>
            Fingerprint {mode}: {fingerprintOf(cached?.rankings[mode]?.prediction.top10)}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * One pill-shaped ranking-mode button. Five are always visible at the top of
 * the match detail panel. The active chip is highlighted with a mode-specific
 * color; inactive chips stay clickable. Switching is instant — no network call,
 * no spinner.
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
  const ACTIVE_STYLE: Record<RankingMode, string> = {
    A: "bg-gradient-to-r from-amber-500 to-yellow-500 text-white shadow-lg shadow-amber-500/40 ring-2 ring-amber-300/60",
    B: "bg-gradient-to-r from-teal-500 to-cyan-600 text-white shadow-lg shadow-teal-500/40 ring-2 ring-cyan-300/60",
    C: "bg-gradient-to-r from-purple-600 to-indigo-600 text-white shadow-lg shadow-purple-600/40 ring-2 ring-purple-300/60",
    D: "bg-gradient-to-r from-yellow-200 via-amber-300 to-white text-slate-950 shadow-lg shadow-yellow-300/40 ring-2 ring-white/70",
    E: "bg-gradient-to-r from-emerald-400 to-lime-400 text-slate-950 shadow-lg shadow-emerald-500/40 ring-2 ring-emerald-200/70",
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

const CANONICAL_STATUS_KEY: Partial<Record<DeepStatsField, string>> = {
  xg: "team_xG",
  xga: "team_xGA",
  goalsFor: "goals_scored",
  goalsAgainst: "goals_conceded",
  corners: "corner_average_per_game",
};

const CANONICAL_SOURCE_FIELD: Partial<Record<DeepStatsField, "xga" | "shots">> = {
  xga: "xga",
  shots: "shots",
};

function usableProviderName(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const name = value.trim();
  const normalized = name.toLowerCase();
  return normalized.includes("unknown") || normalized.includes("synthetic") ? null : name;
}

/** Resolve a visible deep-stat value without inferring provider attribution. */
export function deepStatCellInfo(
  stats: DeepStatsVector,
  side: "home" | "away",
  field: DeepStatsField,
  rawValue: number | null | undefined,
): { value: string; status: string; detail: string; tone: string; source?: string } {
  const provenance = stats.provenance;
  const lineage: DeepStatsFieldProvenance | undefined = provenance?.fields[side][field];
  const lookup = provenance?.statsLookup;
  const teamProfileLookup = provenance?.teamProfileLookup;
  const teamProfileStatus = teamProfileLookup?.totalShots[side];
  const metric = CANONICAL_STATUS_KEY[field];
  const lifecycle = metric ? lookup?.fieldStatuses[metric] : undefined;
  const pendingSources = metric ? lookup?.fieldPendingSources?.[metric] ?? [] : [];
  const hasNumber = typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue >= 0;
  const canonicalSourceField = CANONICAL_SOURCE_FIELD[field];
  const metadataSource = canonicalSourceField
    ? usableProviderName(stats.metadata?.fieldSources?.[side]?.[canonicalSourceField])
    : null;
  const lineageSources = (lineage?.sourceNames ?? [])
    .map(usableProviderName)
    .filter((name): name is string => name !== null);
  const sourceNames = lineageSources.length > 0
    ? lineageSources
    : metadataSource ? [metadataSource] : [];
  const hasAttributedLineage = sourceNames.length > 0;
  const isModelDerived = lineage?.basis === "model_estimate" ||
    lineage?.basis === "market_derived" || lineage?.basis === "shot_proxy";

  if (hasNumber && isModelDerived && lineage) {
    const source = "Source: Model Estimate";
    return {
      value: field === "possession"
        ? `${rawValue.toFixed(0)}%`
        : rawValue.toFixed(field === "xg" || field === "xga" || field === "goalsFor" || field === "goalsAgainst" ? 2 : 1),
      status: "MODEL ESTIMATE",
      tone: "text-amber-300",
      source,
      detail: `${source}. ${lineage.note}`,
    };
  }

  if (hasNumber && hasAttributedLineage) {
    const value = field === "possession"
      ? `${rawValue.toFixed(0)}%`
      : rawValue.toFixed(field === "xg" || field === "xga" || field === "goalsFor" || field === "goalsAgainst" ? 2 : 1);
    const basis = lineage?.basis ?? "provider_stat";
    const statusByBasis: Record<DeepStatsFieldProvenance["basis"], { status: string; tone: string }> = {
      provider_stat: { status: "SOURCED", tone: "text-emerald-300" },
      historical_average: { status: "HISTORICAL", tone: "text-sky-300" },
      team_form: { status: "FORM", tone: "text-sky-300" },
      market_derived: { status: "MARKET-DERIVED", tone: "text-emerald-300" },
      shot_proxy: { status: "PROXY", tone: "text-amber-300" },
      model_estimate: { status: "DERIVED", tone: "text-amber-300" },
    };
    const badge = statusByBasis[basis];
    const sampleNote = lineage?.sampleSize !== null && lineage?.sampleSize !== undefined
      ? ` Sample: ${lineage.sampleSize}.`
      : "";
    const note = lineage?.note ?? `Provider-supplied ${field} statistic.`;
    const source = `Source: ${sourceNames.join(" + ")}`;
    return {
      value,
      status: badge.status,
      tone: badge.tone,
      source,
      detail: `${note} ${source}.${sampleNote}`,
    };
  }

  if (field === "shots" && teamProfileStatus === "deferred") {
    return {
      value: "PENDING",
      status: "PENDING",
      tone: "text-amber-300",
      detail: teamProfileLookup?.reason ?? "Team profile providers have not completed; total shots are not reported as N/A yet.",
    };
  }

  if (lifecycle === "deferred" || lifecycle === "unresolved" || pendingSources.length > 0 ||
      (lookup?.status === "deferred" && lifecycle === undefined)) {
    const pending = pendingSources.length > 0 ? ` Pending source(s): ${pendingSources.join(", ")}.` : "";
    return {
      value: "PENDING",
      status: "PENDING",
      tone: "text-amber-300",
      detail: `${lookup?.fieldReasons?.[metric ?? ""] ?? lookup?.reason ?? "Eligible providers have not completed."}${pending}`,
    };
  }

  if (field === "shots" && teamProfileStatus === "exhausted" && !hasNumber) {
    return {
      value: "N/A",
      status: "EXHAUSTED",
      tone: "text-slate-400",
      detail: teamProfileLookup?.reason ?? `Eligible team-profile sources completed without a total-shots value for ${side}.`,
    };
  }

  if (hasNumber && lineage?.basis === "provider_stat") {
    return {
      value: "—",
      status: "UNVERIFIED",
      tone: "text-amber-300",
      detail: lineage.note,
    };
  }
  if (hasNumber && !lineage) {
    return {
      value: "—",
      status: "UNKNOWN",
      tone: "text-slate-400",
      detail: "This cached result has no field-level provenance; the numeric value is hidden rather than presented as sourced.",
    };
  }
  if (lookup?.status === "not-requested") {
    return {
      value: "N/A",
      status: "NOT CHECKED",
      tone: "text-slate-400",
      detail: lookup.reason ?? "This provider field was not requested for this run.",
    };
  }
  if (lifecycle === "observed" || lifecycle === "conflicting") {
    return {
      value: "N/A",
      status: "NO SIDE VALUE",
      tone: "text-slate-400",
      detail: "The source lifecycle recorded an observation for this metric, but no attributed value is available for this team.",
    };
  }
  const reason = metric ? lookup?.fieldReasons?.[metric] : undefined;
  return {
    value: "N/A",
    status: lifecycle === "exhausted" ? "EXHAUSTED" : "UNAVAILABLE",
    tone: "text-slate-400",
    detail: reason
      ? `No value after eligible source attempts completed (${reason}).`
      : lineage?.note ?? "No attributed source value is available for this field.",
  };
}

function DeepStatsDashboard({ stats, homeName, awayName }: { stats: DeepStatsVector; homeName: string; awayName: string }) {
  const provenance = stats.provenance;
  const advanced = provenance?.advancedEvidence;
  const lookup = provenance?.statsLookup;
  const teamProfileLookup = provenance?.teamProfileLookup;
  const lookupFields = [
    ["team_xG", "Team xG"],
    ["team_xGA", "Team xGA"],
    ["goals_scored", "Goals scored"],
    ["goals_conceded", "Goals conceded"],
  ] as const;
  const rankStatus = provenance?.status ?? "rank-only";
  const statusLabel = rankStatus === "qualified"
    ? "BETTING-QUALIFIED"
    : rankStatus === "pending"
      ? "PENDING"
      : rankStatus === "no-data"
        ? "N/A"
        : "RANK-ONLY";
  const statusTone = rankStatus === "qualified"
    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
    : rankStatus === "pending"
      ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
      : rankStatus === "no-data"
        ? "border-slate-600 bg-slate-800 text-slate-300"
        : "border-amber-500/30 bg-amber-500/5 text-amber-200";
  const rows: Array<{ field: DeepStatsField; label: string; home: number | null | undefined; away: number | null | undefined }> = [
    { field: "xg", label: "Expected goals λ (model forecast)", home: stats.homeXg, away: stats.awayXg },
    { field: "xga", label: "Provider-reported xGA", home: stats.homeXga, away: stats.awayXga },
    { field: "shots", label: "Total shots", home: stats.homeShotsAvg, away: stats.awayShotsAvg },
    { field: "goalsFor", label: "Goals scored per match", home: stats.homeGfAvg, away: stats.awayGfAvg },
    { field: "goalsAgainst", label: "Goals conceded per match", home: stats.homeGaAvg, away: stats.awayGaAvg },
    { field: "shotsOnTarget", label: "Modelled shots on target", home: stats.homeSotAvg, away: stats.awaySotAvg },
    { field: "corners", label: "Modelled corners per match", home: stats.homeCornersAvg, away: stats.awayCornersAvg },
    { field: "cards", label: "Modelled yellow cards per match", home: stats.homeCardsAvg, away: stats.awayCardsAvg },
    { field: "fouls", label: "Modelled fouls per match", home: stats.homeFoulsAvg, away: stats.awayFoulsAvg },
    { field: "possession", label: "Model share (not observed possession)", home: stats.homePossessionPct, away: stats.awayPossessionPct },
  ];

  return (
    <div className="space-y-4">
      <div className={`rounded-lg border p-3 ${statusTone}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[10px] font-bold uppercase tracking-widest">{statusLabel}</span>
          {advanced ? (
            <span className="font-mono text-[10px]">
              Advanced evidence {advanced.observedTotal}/{advanced.requiredTotal} · minimum {advanced.minimumPerTeam} per team
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-relaxed opacity-90">
          {rankStatus === "qualified"
            ? "Provider-attributed xG, xGA and total-shot evidence meets the configured threshold. Picks may be considered for betting, subject to the remaining market/risk checks."
            : rankStatus === "pending"
              ? advanced?.qualified
                ? "The advanced evidence threshold is met; qualified picks remain available while additional eligible provider lookups are pending."
                : provenance?.hasUsableEvidence
                  ? "Any ranking supported by partial source evidence is separated as Rank-Only. No betting-qualified Top Picks are shown while providers remain pending."
                  : "Predictions are withheld until the eligible provider search completes."
              : rankStatus === "no-data"
                ? "No usable source-backed evidence remains; model-only picks are withheld."
                : "Partial source evidence may be used for Rank-Only display only. This match is not betting-qualified."}
        </p>
        {provenance?.reason ? <p className="mt-1 text-[10px] leading-relaxed opacity-75">{provenance.reason}</p> : null}
        {lookup?.status === "deferred" ? (
          <p className="mt-1 text-[10px] leading-relaxed text-amber-200/90">
            Canonical provider status: pending — {lookup.reason ?? "eligible source attempts remain"}
          </p>
        ) : null}
        {teamProfileLookup?.status === "deferred" ? (
          <p className="mt-1 text-[10px] leading-relaxed text-amber-200/90">
            Team profile status: pending — {teamProfileLookup.reason ?? "eligible profile sources remain in progress"}
          </p>
        ) : null}
        {lookup || teamProfileLookup ? (
          <details className="mt-2 rounded-md border border-slate-700/80 bg-slate-950/25 px-2 py-1.5 text-[10px]">
            <summary className="cursor-pointer font-semibold text-slate-300">
              Provider lookup details{lookup ? `: ${lookup.status}${lookup.fromCache === true ? " · cached" : lookup.fromCache === false ? " · fresh lookup" : ""}` : ""}
            </summary>
            <div className="mt-2 space-y-1 leading-relaxed text-slate-400">
              {lookup ? (
                <>
                  <div>Canonical stats attempted: {lookup.sourcesAttempted.length ? lookup.sourcesAttempted.join(", ") : "No completed provider attempts recorded."}</div>
                  <div>Canonical stats contributed: {lookup.sourcesContributed.length ? lookup.sourcesContributed.join(", ") : "No canonical provider fields contributed."}</div>
                  <div className="grid gap-x-3 sm:grid-cols-2">
                    {lookupFields.map(([field, label]) => {
                      const status = lookup.fieldStatuses[field] ?? "not returned";
                      const pending = lookup.fieldPendingSources?.[field] ?? [];
                      const reason = lookup.fieldReasons?.[field];
                      return (
                        <div key={field}>
                          <span className="text-slate-300">{label}:</span> {status}
                          {pending.length ? ` · pending ${pending.join(", ")}` : ""}
                          {reason ? ` · ${reason}` : ""}
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : null}
              {teamProfileLookup ? (
                <>
                  <div>
                    Team profiles: {teamProfileLookup.status} · home {teamProfileLookup.teams.home} · away {teamProfileLookup.teams.away}
                  </div>
                  <div>
                    Total shots: home {teamProfileLookup.totalShots.home} · away {teamProfileLookup.totalShots.away}
                  </div>
                  <div>
                    Profile sources contributed: {teamProfileLookup.sourcesContributed.length
                      ? teamProfileLookup.sourcesContributed.join(", ")
                      : "No source-backed profile fields contributed."}
                  </div>
                  {teamProfileLookup.reason ? <div>{teamProfileLookup.reason}</div> : null}
                </>
              ) : null}
            </div>
          </details>
        ) : null}
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-700 bg-slate-800 p-4">
        <table className="w-full min-w-[520px] text-center text-xs font-mono">
          <thead>
            <tr className="border-b border-slate-700 text-slate-400 text-[11px] uppercase">
              <th className="py-2 text-left font-sans text-amber-300">{homeName}</th>
              <th className="py-2 px-3">Metric</th>
              <th className="py-2 text-right font-sans text-amber-300">{awayName}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700 text-slate-200">
            {rows.map((row) => {
              const home = deepStatCellInfo(stats, "home", row.field, row.home);
              const away = deepStatCellInfo(stats, "away", row.field, row.away);
              return (
                <tr key={row.field}>
                  <td className="py-2 text-left align-top">
                    <div className="font-bold text-amber-300">{home.value}</div>
                    <div className={`mt-0.5 text-[9px] font-bold ${home.tone}`} title={home.detail}>{home.status}</div>
                    {home.source ? (
                      <div data-testid={`deep-stat-${row.field}-home-source`} className="mt-0.5 max-w-[150px] break-words text-[8px] leading-tight text-slate-500" title={home.detail}>
                        {home.source}
                      </div>
                    ) : null}
                  </td>
                  <td className="py-2 px-3 text-slate-400 font-sans">
                    <div>{row.label}</div>
                    {row.field === "xg" || row.field === "possession" ? (
                      <div className="mt-0.5 text-[9px] text-slate-500">Derived model output; not a target-match observation</div>
                    ) : null}
                  </td>
                  <td className="py-2 text-right align-top">
                    <div className="font-bold text-amber-300">{away.value}</div>
                    <div className={`mt-0.5 text-[9px] font-bold ${away.tone}`} title={away.detail}>{away.status}</div>
                    {away.source ? (
                      <div data-testid={`deep-stat-${row.field}-away-source`} className="mt-0.5 max-w-[150px] break-words text-[8px] leading-tight text-slate-500" title={away.detail}>
                        {away.source}
                      </div>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {stats.marketHomeProb !== null && (
              <tr className="bg-amber-400/5">
                <td className="py-2 text-left font-bold text-emerald-300">{stats.marketHomeProb}% · MARKET</td>
                <td className="py-2 px-3 text-slate-300 font-sans font-medium">
                  De-vigged bookmaker implied probabilities (1X2)
                  <div className="mt-0.5 text-[9px] text-slate-500">Market-derived context, not an oracle outcome observation</div>
                </td>
                <td className="py-2 text-right font-bold text-emerald-300">{stats.marketAwayProb}% (X: {stats.marketDrawProb}%)</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wider text-slate-300">
          <span>Sources that contributed to this result</span>
          {provenance?.statsLookup ? (
            <span className="font-mono text-[10px] normal-case text-slate-500">
              Canonical stats: {provenance.statsLookup.status}{provenance.statsLookup.fromCache ? " · cache" : ""}
            </span>
          ) : null}
        </div>
        {stats.sources.length > 0 ? (
          <div className="grid grid-cols-1 gap-2 text-xs font-mono sm:grid-cols-2">
            {stats.sources.map((source) => (
              <div key={source.name} className="rounded-md border border-slate-700 p-2">
                <div className="font-bold text-slate-200">{source.name}</div>
                <div className="mt-1 text-[10px] leading-relaxed text-slate-400">{source.coverage}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-slate-700 bg-slate-900/40 p-3 text-xs text-slate-400">
            No source was recorded as contributing data to this result. Displayed numeric model-only values are suppressed.
          </div>
        )}
        <p className="mt-2 text-[10px] leading-relaxed text-slate-500">
          Per-field badges distinguish provider statistics, historical/team-form inputs, model-derived estimates and proxies. Missing fields are shown as N/A or Pending; provider names are not inferred from non-null values.
        </p>
      </div>
    </div>
  );
}

function Empty() {
  return <p className="text-sm text-slate-500">No markets met these strict thresholds for this fixture.</p>;
}

type OddsDisplay = {
  details?: string | null;
  overUnder?: number | null;
  homeML?: number | null;
  drawML?: number | null;
  awayML?: number | null;
};

function OddsView({ odds, home, away }: { odds: OddsDisplay; home: string; away: string }) {
  return (
    <div className="space-y-2 text-sm font-mono">
      {odds.details ? (
        <div className="flex justify-between">
          <span className="text-slate-400 font-sans text-xs">Handicap</span>
          <span className="font-bold text-slate-200">{odds.details}</span>
        </div>
      ) : null}
      {odds.overUnder ? (
        <div className="flex justify-between">
          <span className="text-slate-400 font-sans text-xs">Total Goals (O/U)</span>
          <span className="font-bold text-amber-300">{odds.overUnder}</span>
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

function MultiBookOddsView({
  quotes,
  home,
  away,
}: {
  quotes: MatchAllRankingsResponse["multiBookOdds"];
  home: string;
  away: string;
}) {
  const formatDecimal = (value: number) =>
    Number.isFinite(value) && value > 1 ? value.toFixed(2) : "—";

  return (
    <div className="space-y-2">
      <div className="text-right font-mono text-[9px] uppercase tracking-wide text-slate-500">
        Decimal odds
      </div>
      {quotes.map((quote) => (
        <div key={quote.bookmaker} className="rounded-md border border-slate-700 p-2">
          <div className="mb-2 font-mono text-xs font-bold text-slate-200">{quote.bookmaker}</div>
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              [home, quote.homeOdds],
              ["Draw", quote.drawOdds],
              [away, quote.awayOdds],
            ].map(([label, value]) => (
              <div key={label} className="rounded border border-slate-700/80 px-1 py-1.5">
                <div className="truncate font-sans text-[9px] uppercase text-slate-400">{label}</div>
                <div className="font-mono text-sm font-bold text-slate-100">
                  {formatDecimal(value as number)}
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function MlBox({ label, ml }: { label: string; ml: number | null | undefined }) {
  return (
    <div className="rounded-md border border-slate-700 px-2 py-2">
      <div className="text-[10px] uppercase text-slate-400 font-sans">{label}</div>
      <div className="font-mono text-slate-200 font-bold">
        {ml === null || ml === undefined ? "—" : ml > 0 ? `+${ml}` : ml}
      </div>
    </div>
  );
}

function FormPanel({ title, form }: { title: string; form: TeamForm | null }) {
  return (
    <Section title={`Form · ${title}`} subtitle={form ? `Last ${form.games.length} · ${form.points} pts` : "Recent matches"}>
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
            GF Avg: <strong className="text-slate-200">{form.gfAvg.toFixed(2)}</strong> · GA Avg: <strong className="text-slate-200">{form.gaAvg.toFixed(2)}</strong>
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
