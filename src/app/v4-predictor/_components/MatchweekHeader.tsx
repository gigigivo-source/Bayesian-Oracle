"use client";

/**
 * Command centre header: what week it is, how long is left, what the month
 * has earned so far. Sticky, because the countdown is the one piece of
 * information that changes the user's behaviour mid-scroll.
 */

import { useEffect, useState } from "react";

function parts(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return {
    d: Math.floor(total / 86400),
    h: Math.floor((total % 86400) / 3600),
    m: Math.floor((total % 3600) / 60),
    s: total % 60,
  };
}

export function MatchweekHeader({
  week,
  deadline,
  monthlyTotal,
  monthWeeks,
}: {
  week: number;
  /** ISO timestamp of the first kickoff in the slate, or null when unknown. */
  deadline: string | null;
  monthlyTotal: number | null;
  monthWeeks: number;
}) {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // Render the countdown only after mount so server and client agree.
  const target = deadline ? Date.parse(deadline) : NaN;
  const hasClock = now !== null && Number.isFinite(target);
  const left = hasClock ? parts(target - now!) : null;
  const urgent = hasClock && target - now! < 6 * 3600 * 1000;
  const passed = hasClock && target - now! <= 0;

  return (
    <header className="sticky top-0 z-30 -mx-4 mb-5 border-b border-white/[0.07] bg-[#0b0d12]/85 px-4 pb-3 pt-3 backdrop-blur-xl">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">
            December · week {week - 12} of {monthWeeks}
          </p>
          <h1 className="mt-0.5 text-[22px] font-black leading-none tracking-tight text-white">
            Matchweek {week}
          </h1>
        </div>

        <div className="shrink-0 text-right">
          <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">
            Month
          </p>
          <p className="mt-0.5 font-mono text-[22px] font-black leading-none tabular-nums text-amber-300">
            {monthlyTotal === null ? "—" : monthlyTotal}
            <span className="ml-0.5 text-[12px] font-semibold text-slate-500">pts</span>
          </p>
        </div>
      </div>

      {hasClock && (
        <div
          className={`mt-2.5 flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-[11px] font-semibold ring-1 ring-inset ${
            passed
              ? "bg-red-500/10 text-red-300 ring-red-400/25"
              : urgent
                ? "bg-orange-500/10 text-orange-300 ring-orange-400/25"
                : "bg-white/[0.04] text-slate-400 ring-white/[0.08]"
          }`}
          role="timer"
          aria-live="off"
        >
          <span aria-hidden className="tabular-nums">
            {passed ? "⏱" : "⏳"}
          </span>
          <span className="tabular-nums">
            {passed ? (
              "Deadline passed"
            ) : (
              <>
                Locks in{" "}
                <strong className="font-bold text-white">
                  {left!.d > 0 ? `${left!.d}d ` : ""}
                  {String(left!.h).padStart(2, "0")}:{String(left!.m).padStart(2, "0")}:
                  {String(left!.s).padStart(2, "0")}
                </strong>
              </>
            )}
          </span>
        </div>
      )}
    </header>
  );
}
