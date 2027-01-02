"use client";

/**
 * Paradigm B card — one fixture, one thumb, no chrome.
 *
 * Reading order is engineered:
 *   1. scoreline  (2xl/black) — the only thing actually submitted
 *   2. badge      (SNIPE / LOCK / REVIEW + points at stake)
 *   3. teams      (semibold, truncating)
 *   4. category   (11px, muted)
 *   5. review why (only on REVIEW cards)
 *
 * An overridden card keeps the engine line as a struck-through ghost above the
 * new one, so the machine's answer never disappears.
 */

import { TeamBadge } from "@/app/_components/ui";
import { TIER, tierFor } from "./tokens";
import { OUTCOME_LABEL, outcomeOf, type Override } from "./useOverrides";
import type { SlateRow } from "./useSlate";
import type { V8QuoteCheck } from "@/lib/v8-causal-snapshot/types";
import { countdownAt, formatRemaining, useNow } from "./useCountdown";
import { fixtureCutoffForInput, fixtureLockState } from "./fixtureLock";

export function CommanderCard({
  home,
  away,
  homeLogo,
  awayLogo,
  state,
  kickoffAt,
  cutoffAt,
  locked: lockedProp,
  actual,
  category,
  engineLine,
  status,
  insufficientReason,
  v8,
  superSport,
  source,
  reviewReason,
  override,
  onChange,
  onRevert,
  index,
  model = "v8",
  quote,
  quoteRequired = false,
  quoteChecking = false,
  onCheckQuote,
}: {
  home: string;
  model?: "v4" | "v5" | "v6" | "v8";
  /** Option-B state; absent for legacy models/responses. */
  quote?: V8QuoteCheck | null;
  quoteRequired?: boolean;
  quoteChecking?: boolean;
  onCheckQuote?: () => void;
  away: string;
  /** Crest URL from the feed; null renders initials (see `TeamBadge`). */
  homeLogo: string | null;
  awayLogo: string | null;
  state: "pre" | "in" | "post";
  /** Existing fixture kickoff; the one-hour boundary is derived from it. */
  kickoffAt?: string;
  /** Per-fixture lock boundary and server projection for V8 rows. */
  cutoffAt?: string | null;
  locked?: boolean;
  /** Final score when played. Shown alongside the pick so a result is never
   *  presented without the prediction it is being judged against. */
  actual: [number, number] | null;
  category: string;
  engineLine: string;
  status?: SlateRow["status"];
  insufficientReason?: string | null;
  v8?: SlateRow["v8"];
  superSport?: SlateRow["superSport"];
  source?: SlateRow["source"];
  reviewReason: string | null;
  override: Override | null;
  onChange: () => void;
  onRevert: () => void;
  index: number;
}) {
  const { tier, pts, label } = tierFor(category, reviewReason, status);
  const now = useNow();
  const lockInput = { kickoffAt, cutoffAt, locked: lockedProp };
  const hasLockInput = kickoffAt !== undefined || cutoffAt !== undefined;
  const resolvedCutoffAt = fixtureCutoffForInput(lockInput);
  const lockState = model === "v8" && hasLockInput
    ? fixtureLockState(lockInput, now)
    : { cutoffAt: resolvedCutoffAt, locked: false };
  const lockRemaining = countdownAt(resolvedCutoffAt, now);
  const locked = lockedProp === true ||
    (model === "v8" && hasLockInput ? lockState.locked : lockRemaining?.passed === true);
  const style = TIER[tier];
  const unavailable = status === "unavailable";
  const insufficient = unavailable || status === "data_insufficient";
  const quoteStatus = quoteRequired
    ? quote?.status ?? (quoteChecking ? "checking" : "unchecked")
    : null;
  const quoteBlocked = quoteStatus !== null && quoteStatus !== "current";
  const isSuperSport = source === "supersport-causal-csv" || category.startsWith("SUPERSPORT:");
  const submitted = insufficient ? "—" : override?.scoreline ?? engineLine;
  const changed = !insufficient && Boolean(override) && override!.scoreline !== engineLine;
  const submittedOutcome = submitted === "—" ? null : outcomeOf(submitted);
  const badgeLabel = insufficient
    ? unavailable ? "UNAVAILABLE" : "DATA INSUFFICIENT"
    : locked ? "LOCKED"
    : quoteStatus === "stale" ? "STALE"
      : quoteStatus === "quote_unavailable" ? "QUOTE UNAVAILABLE"
        : quoteStatus === "checking" ? "CHECKING QUOTE"
          : quoteStatus === "unchecked" ? "CHECK QUOTE"
          : isSuperSport
      ? "SUPERSPORT EP"
      : model === "v5"
        ? category === "V5: SAFETY NET" ? "SAFETY NET" : "XG GRID"
        : model === "v6"
          ? "HYBRID"
          : model === "v8"
            ? "V8 ENSEMBLE"
            : tier === "review" ? "REVIEW" : tier === "snipe" ? "SNIPE" : "LOCK";
  const insufficientDetail = isSuperSport
    ? insufficientReason === "fallback_unavailable"
      ? "causal CSV or schedule provider unavailable"
      : insufficientReason === "prediction_unavailable"
        ? "SuperSport EP generation failed"
        : "causal xG/form samples are insufficient"
    : insufficientReason === "model_unavailable"
      ? "frozen V8 model unavailable"
      : insufficientReason === "prediction_unavailable"
        ? "V8 could not produce a valid prediction"
        : "required causal features, xG, or odds are unavailable";
  const displayReason = insufficient
    ? `${unavailable ? "Data unavailable" : "Data insufficient"} — ${insufficientDetail}`
    : locked ? "LOCKED — this fixture's causal cutoff has passed."
    : quoteStatus === "stale"
      ? "STALE — live same-book implied-probability drift exceeds 5%; verify before submission."
      : quoteStatus === "quote_unavailable"
        ? `QUOTE UNAVAILABLE — ${quote?.reason ?? "live quote missing"}; pick is not ready for submission.`
        : quoteStatus === "checking"
          ? "Checking the live same-book quote."
          : quoteStatus === "unchecked"
          ? "Check the live same-book quote before submission."
          : reviewReason;

  return (
    <li
      className={`relative overflow-hidden rounded-2xl border ${style.card} animate-[fadeUp_240ms_ease-out_backwards]`}
      style={{ animationDelay: `${Math.min(index, 8) * 40}ms` }}
      data-tier={tier}
      data-locked={locked || undefined}
      data-quote-status={quoteStatus ?? undefined}
    >
      <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${style.rail}`} />

      <div className="flex items-center gap-3 py-3.5 pl-4 pr-3">
        {/* 1 · scoreline */}
        <div className="flex w-[4.5rem] shrink-0 flex-col items-center">
          <span
            className={`font-mono text-[26px] font-black leading-none tabular-nums tracking-tight ${
              changed ? "text-white" : style.score
            }`}
          >
            {submitted}
          </span>
          <span className="mt-1 text-[9px] font-bold uppercase tracking-[0.12em] text-slate-500">
            {submittedOutcome ? OUTCOME_LABEL[submittedOutcome] : ""}
          </span>
        </div>

        <span aria-hidden className="my-0.5 w-px self-stretch bg-white/[0.07]" />

        {/* 2–5 */}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`rounded px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.10em] ${style.badge}`}>
              {badgeLabel}
            </span>
            <span className={`text-[11px] font-bold tabular-nums ${style.score}`}>
              {insufficient ? "No pick" : quoteBlocked ? "0 pts" : `${pts} pts`}
            </span>
            {changed && (
              <span className="rounded bg-orange-500/20 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.10em] text-orange-200 ring-1 ring-inset ring-orange-400/40">
                Manual
              </span>
            )}
          </div>

          <div className="mt-1.5 flex items-center gap-1.5">
            <TeamBadge logo={homeLogo} name={home} size={16} />
            <p className="min-w-0 truncate text-[15px] font-semibold leading-tight text-white">
              {home}
              <span className="mx-1 font-normal text-slate-500">v</span>
              {away}
            </p>
            <TeamBadge logo={awayLogo} name={away} size={16} />
          </div>

          <p className={`mt-0.5 truncate text-[11px] leading-tight ${style.sub}`}>{label}</p>
          {model === "v8" && v8 && !insufficient && (
            <p className="mt-0.5 font-mono text-[10px] leading-tight text-cyan-200/70">
              Expected pts {v8.expectedPoints.toFixed(2)} · P(outcome) {(v8.outcomeProbability * 100).toFixed(1)}%
            </p>
          )}
          {isSuperSport && superSport && "expectedPoints" in superSport && !insufficient && (
            <p className="mt-0.5 font-mono text-[10px] leading-tight text-cyan-200/70">
              EP {superSport.expectedPoints.toFixed(2)} · P(outcome) {(superSport.outcomeProbability * 100).toFixed(1)}% · causal CSV
            </p>
          )}
          {quote && !insufficient && (
            <p className={`mt-0.5 font-mono text-[10px] leading-tight ${quote.status === "stale" ? "text-red-300" : "text-emerald-300/80"}`}>
              Same-book quote drift {typeof quote.drift === "number" && Number.isFinite(quote.drift)
                ? `${(quote.drift * 100).toFixed(1)}%`
                : "N/A"} · {quote.selection ?? "1X2"}
            </p>
          )}

          {model === "v8" && (hasLockInput || locked) && !insufficient && (
            <p className="mt-0.5 font-mono text-[10px] leading-tight text-slate-400">
              {locked ? "LOCKED" : lockRemaining ? `Locks in ${formatRemaining(lockRemaining)}` : resolvedCutoffAt ? "Lock status pending" : "LOCKED — lock time unavailable"}
            </p>
          )}

          {/* Status and the real result. The original dashboard exposed both;
              hiding them turned a reviewable pick into an unverifiable one. */}
          <div className="mt-1 flex items-center gap-1.5">
            <span
              className={`rounded px-1 py-0.5 text-[9px] font-black uppercase tracking-[0.08em] ${
                state === "post"
                  ? "bg-slate-700/60 text-slate-300"
                  : state === "in"
                    ? "bg-red-500/20 text-red-300"
                    : "bg-amber-500/15 text-amber-300"
              }`}
            >
              {state === "post" ? "FT" : state === "in" ? "LIVE" : "UPCOMING"}
            </span>
            {actual && (
              <span className="font-mono text-[11px] font-bold tabular-nums text-slate-300">
                {actual[0]}–{actual[1]}
              </span>
            )}
          </div>

          {changed && (
            <p className="mt-1 font-mono text-[10px] leading-none text-slate-500">
              engine <span className="line-through">{engineLine}</span>
            </p>
          )}

          {displayReason && (!changed || quoteBlocked) && (
            <p className={`mt-2 flex items-start gap-1.5 rounded-md px-2 py-1.5 text-[11px] leading-snug ring-1 ring-inset ${insufficient ? "bg-slate-700/20 text-slate-300 ring-white/10" : "bg-orange-500/10 text-orange-200 ring-orange-400/20"}`}>
              <span aria-hidden className="mt-px shrink-0">{insufficient ? "i" : "⚠"}</span>
              <span className="min-w-0">{displayReason}</span>
            </p>
          )}
        </div>

        {/* action */}
        <div className="shrink-0 self-center">
          {insufficient ? (
            <span className="rounded-lg px-2 py-2 text-[10px] font-bold uppercase text-slate-500 ring-1 ring-inset ring-white/10">
              No pick
            </span>
          ) : locked ? (
            <button
              type="button"
              disabled
              aria-label={`Change prediction for ${home} versus ${away}`}
              className="rounded-lg px-2.5 py-2 text-[11px] font-bold text-slate-500 ring-1 ring-inset ring-white/10 disabled:opacity-50"
            >
              Change
            </button>
          ) : quoteStatus === "unchecked" || quoteStatus === "checking" ? (
            <button
              type="button"
              onClick={onCheckQuote}
              disabled={quoteChecking}
              className="rounded-lg px-2.5 py-2 text-[11px] font-bold text-cyan-200 ring-1 ring-inset ring-cyan-400/30 disabled:opacity-50"
            >
              {quoteChecking ? "Checking…" : "Check quote"}
            </button>
          ) : quoteBlocked ? (
            <span className="rounded-lg px-2 py-2 text-[10px] font-bold uppercase text-red-200 ring-1 ring-inset ring-red-400/30">
              {quoteStatus === "stale" ? "STALE" : "Quote unavailable"}
            </span>
          ) : changed ? (
            <button
              type="button"
              onClick={onRevert}
              className="rounded-lg px-2 py-2 text-[11px] font-semibold text-slate-400 underline decoration-slate-600 underline-offset-2"
            >
              Revert
            </button>
          ) : (
            <button
              type="button"
              onClick={onChange}
              aria-label={`Change prediction for ${home} versus ${away}`}
              className={`rounded-lg px-2.5 py-2 text-[11px] font-bold ${
                tier === "review"
                  ? "bg-orange-500/20 text-orange-100 ring-1 ring-inset ring-orange-400/40"
                  : "text-slate-500 ring-1 ring-inset ring-white/10"
              }`}
            >
              Change
            </button>
          )}
        </div>
      </div>
    </li>
  );
}
