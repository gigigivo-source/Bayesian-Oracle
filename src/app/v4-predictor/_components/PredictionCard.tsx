"use client";

/**
 * One fixture in the competition slate.
 *
 * Reading order is engineered, not incidental:
 *   1. left rail (colour)  → SNIPE gold vs LOCK cyan vs REVIEW orange
 *   2. badge + points      → "SNIPE · 20 pts"
 *   3. the scoreline       → the thing actually submitted
 *   4. teams               → context, lowest priority
 *   5. reason (review only)→ appears last, only when it must
 *
 * A card that has been overridden keeps the engine line visible and struck
 * through. The user must never lose sight of what the machine said.
 */

import { TIER_STYLES, targetFor, type PickTier } from "./tokens";
import {
  OUTCOME_LABEL,
  OUTCOME_LINES,
  outcomeOf,
  type Override,
} from "./useOverrideState";

export interface PredictionCardProps {
  home: string;
  away: string;
  category: string;
  engineLine: string;
  reviewReason?: string | null;
  override?: Override | null;
  onOverride: () => void;
  onRevert: () => void;
  index: number;
}

export function PredictionCard({
  home,
  away,
  category,
  engineLine,
  reviewReason,
  override,
  onOverride,
  onRevert,
  index,
}: PredictionCardProps) {
  const { pts } = targetFor(category);
  const tier: PickTier = reviewReason ? "review" : pts === 20 ? "snipe" : "lock";
  const s = TIER_STYLES[tier];
  const submitting = override?.scoreline ?? engineLine;
  const changed = Boolean(override) && override!.scoreline !== engineLine;
  const engineOutcome = outcomeOf(engineLine);

  return (
    <li
      className={`group relative overflow-hidden rounded-2xl border ${s.card} transition-colors duration-200`}
      style={{ animationDelay: `${Math.min(index, 9) * 35}ms` }}
      data-tier={tier}
      data-overridden={changed ? "true" : "false"}
    >
      {/* 1 · tier rail */}
      <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${s.rail}`} />

      <div className="flex items-start gap-3 py-3.5 pl-4 pr-3.5 sm:gap-4">
        {/* 3 · the submitted scoreline — biggest thing on the card */}
        <div className="flex w-[4.75rem] shrink-0 flex-col items-center">
          <span
            className={`font-mono text-2xl font-black leading-none tabular-nums tracking-tight ${
              changed ? "text-white" : s.score
            }`}
          >
            {submitting}
          </span>
          {changed && (
            <span className="mt-1 font-mono text-[10px] leading-none text-slate-500 line-through">
              {engineLine}
            </span>
          )}
          {!changed && engineOutcome && (
            <span className="mt-1 text-[10px] font-medium uppercase tracking-wider text-slate-500">
              {OUTCOME_LABEL[engineOutcome]}
            </span>
          )}
          {changed && (
            <span className="mt-1 text-[10px] font-medium uppercase tracking-wider text-orange-300">
              {OUTCOME_LABEL[outcomeOf(submitting)!]}
            </span>
          )}
        </div>

        {/* divider */}
        <span aria-hidden className="my-0.5 w-px self-stretch bg-white/[0.08]" />

        {/* 4 · teams + 2 · badge */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider ${s.badge}`}
            >
              {s.label}
            </span>
            <span className={`text-[11px] font-semibold tabular-nums ${s.score}`}>
              {pts} pts
            </span>
            {changed && (
              <span className="rounded-md bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-orange-300 ring-1 ring-inset ring-orange-400/30">
                Manual
              </span>
            )}
          </div>

          <p className="mt-1.5 truncate text-[15px] font-semibold leading-tight text-white">
            {home}
            <span className="mx-1.5 text-slate-500">v</span>
            {away}
          </p>

          <p className={`mt-0.5 truncate text-[11px] leading-tight ${s.accentText}`}>
            {category.replace(/^(LOCK|SNIPE):\s*/, "")}
          </p>

          {/* 5 · review reason — only ever present on a REVIEW card */}
          {reviewReason && (
            <p className="mt-2 flex items-start gap-1.5 rounded-lg bg-orange-500/10 px-2 py-1.5 text-[11px] leading-snug text-orange-200 ring-1 ring-inset ring-orange-400/20">
              <span aria-hidden className="mt-px shrink-0 text-[12px] leading-none">⚠</span>
              <span className="min-w-0">{reviewReason}</span>
            </p>
          )}
        </div>

        {/* action */}
        <div className="shrink-0 self-center">
          {changed ? (
            <button
              type="button"
              onClick={onRevert}
              className="rounded-lg px-2 py-1.5 text-[11px] font-semibold text-slate-400 underline decoration-slate-600 underline-offset-2 transition-colors hover:text-white"
            >
              Revert
            </button>
          ) : (
            <button
              type="button"
              onClick={onOverride}
              aria-label={`Change prediction for ${home} versus ${away}`}
              className={`rounded-lg px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                tier === "review"
                  ? "bg-orange-500/15 text-orange-200 ring-1 ring-inset ring-orange-400/30 hover:bg-orange-500/25"
                  : "text-slate-500 hover:bg-white/[0.06] hover:text-white"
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

export { OUTCOME_LINES };
