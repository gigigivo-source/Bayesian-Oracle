"use client";

/**
 * Paradigm B header — matchweek, countdown, month total, and a progress bar
 * showing how much of the slate has been reviewed.
 *
 * Sticky, because the countdown is the only value that changes the user's
 * behaviour while scrolling.
 */

import { COMPETITION_CONFIG, isSet } from "../competition.config";
import { formatRemaining, useCountdown } from "./useCountdown";

export function CommanderHeader({
  week,
  reviewsOutstanding,
  total,
  nav,
  model = "v8",
  deadlineIso,
  deadlinePassed,
  deadlineLabel,
  lockedLabel,
}: {
  week: number | null;
  reviewsOutstanding: number;
  total: number;
  model?: "v4" | "v5" | "v6" | "v8";
  /** V8 uses the snapshot's authoritative causal cutoff. */
  deadlineIso?: string | null;
  /** Server-computed lock state for the snapshot or the final fixture lock. */
  deadlinePassed?: boolean;
  /** Rolling V8 shows the next fixture boundary rather than the slate freeze. */
  deadlineLabel?: string;
  lockedLabel?: string;
  /** Matchweek timeline control, rendered under the title. */
  nav?: React.ReactNode;
}) {
  const configuredDeadline = deadlineIso === undefined
    ? COMPETITION_CONFIG.deadlineIso
    : deadlineIso;
  const remaining = useCountdown(configuredDeadline);
  const monthIndex = week === null ? null : week - COMPETITION_CONFIG.monthStartWeek + 1;
  const passed = deadlinePassed === true || remaining?.passed === true;
  const urgent = remaining !== null && !passed && remaining.ms < 6 * 3600_000;
  const remainingLabel = deadlineLabel ?? "Locks in";
  const passedLabel = lockedLabel ?? "Deadline passed";

  return (
    <header className="safe-top sticky top-0 z-30 border-b border-white/[0.07] bg-[#0A0C10]/90 backdrop-blur-xl">
      <div className="mx-auto flex max-w-md items-start justify-between gap-3 px-4 pb-2.5 pt-3">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">
            {model === "v5"
              ? "V5 · xG + Safety Net"
              : model === "v6"
                ? "V6 · Hybrid Market"
                : model === "v8"
                  ? "V8 · No-Cheat Ensemble"
                  : monthIndex !== null && monthIndex >= 1 && monthIndex <= COMPETITION_CONFIG.monthWeeks
                ? `December · week ${monthIndex} of ${COMPETITION_CONFIG.monthWeeks}`
                : "Premier League"}
          </p>
          <h1 className="mt-0.5 text-[22px] font-black leading-none tracking-tight text-white">
            {week === null ? "—" : `Matchweek ${week}`}
          </h1>
          {nav && <div className="mt-2">{nav}</div>}
        </div>

        <div className="shrink-0 text-right">
          {/* Cumulative SEASON points, not a monthly figure. The Monthly
              Leaderboard resets each month, so labelling this "Month" told the
              user they had banked 880 points inside a month that had not yet
              completed a single round. */}
          {model !== "v4" ? (
            <>
              <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">Model</p>
              <p className="mt-0.5 text-[15px] font-black leading-none text-cyan-300">{model.toUpperCase()}</p>
            </>
          ) : (
            <>
              <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">Season</p>
              <p className="mt-0.5 font-mono text-[22px] font-black leading-none tabular-nums text-amber-300">
                {isSet(COMPETITION_CONFIG.runningTotalPts) ? COMPETITION_CONFIG.runningTotalPts : "—"}
                <span className="ml-0.5 text-[11px] font-bold text-slate-500">pts</span>
              </p>
            </>
          )}
        </div>
      </div>

      <div className="mx-auto flex max-w-md items-center gap-2 px-4 pb-2.5">
        {remaining || passed ? (
          <span
            role="timer"
            className={`flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-bold tabular-nums ring-1 ring-inset ${
              passed
                ? "bg-red-500/10 text-red-300 ring-red-400/25"
                : urgent
                  ? "bg-orange-500/10 text-orange-300 ring-orange-400/25"
                  : "bg-white/[0.04] text-slate-300 ring-white/[0.08]"
            }`}
          >
            <span aria-hidden>{passed ? "⏱" : "⏳"}</span>
            {passed ? passedLabel : remaining ? `${remainingLabel} ${formatRemaining(remaining)}` : "Deadline pending"}
          </span>
        ) : (
          <span className="rounded-lg bg-white/[0.04] px-2 py-1 text-[11px] font-semibold text-slate-500 ring-1 ring-inset ring-white/[0.08]">
            Deadline not set
          </span>
        )}

        <span className="ml-auto text-[11px] font-semibold tabular-nums text-slate-400">
          {reviewsOutstanding > 0 ? (
            <span className="text-orange-300">{reviewsOutstanding} to review</span>
          ) : (
            <span className="text-emerald-300">Ready · {total} pts</span>
          )}
        </span>
      </div>
    </header>
  );
}
