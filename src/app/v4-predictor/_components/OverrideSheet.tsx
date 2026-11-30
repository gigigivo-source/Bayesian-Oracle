"use client";

/**
 * Paradigm B override — a bottom sheet, not a modal.
 *
 * The target device is a phone held one-handed, so the controls live at the
 * bottom where the thumb reaches. The engine's own outcome is filtered out of
 * the list: choosing it is indistinguishable from reverting, and offering it
 * would just be a third way to do nothing.
 *
 * Every control is at least 44px tall (WCAG 2.5.5).
 */

import { useEffect, useRef } from "react";
import {
  OUTCOME_LABEL,
  OUTCOME_LINES,
  outcomeOf,
  type Outcome,
} from "./useOverrides";

export function OverrideSheet({
  open,
  home,
  away,
  engineLine,
  currentLine,
  reason,
  onPick,
  onClose,
}: {
  open: boolean;
  home: string;
  away: string;
  engineLine: string;
  currentLine: string;
  reason: string;
  onPick: (scoreline: string) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open, onClose]);

  if (!open) return null;

  const engineOutcome = outcomeOf(engineLine);
  const options = (["home", "draw", "away"] as Outcome[]).filter((o) => o !== engineOutcome);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center">
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sheet-title"
        tabIndex={-1}
        className="relative w-full max-w-md rounded-t-3xl border-t border-white/10 bg-[#12151D] px-4 pb-6 pt-3 shadow-2xl outline-none"
      >
        <div aria-hidden className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/15" />

        <h2 id="sheet-title" className="text-[15px] font-bold text-white">
          {home} <span className="font-normal text-slate-500">v</span> {away}
        </h2>
        <p className="mt-0.5 text-[12px] text-slate-400">
          Engine: <span className="font-mono font-semibold text-slate-200">{engineLine}</span>
        </p>
        {reason && (
          <p className="mt-2 rounded-md bg-orange-500/10 px-2 py-1.5 text-[11px] leading-snug text-orange-200">
            {reason}
          </p>
        )}

        <div className="mt-4 space-y-3">
          {options.map((outcome) => (
            <div key={outcome}>
              <p className="mb-1.5 text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
                {OUTCOME_LABEL[outcome]}
              </p>
              <div className="grid grid-cols-4 gap-2">
                {OUTCOME_LINES[outcome].map((line) => {
                  const active = line === currentLine;
                  return (
                    <button
                      key={line}
                      type="button"
                      onClick={() => onPick(line)}
                      className={`rounded-xl py-3 font-mono text-[15px] font-bold tabular-nums transition-colors ${
                        active
                          ? "bg-amber-400 text-slate-950"
                          : "bg-white/[0.05] text-slate-100 ring-1 ring-inset ring-white/10 active:bg-white/[0.12]"
                      }`}
                    >
                      {line}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="mt-4 w-full rounded-xl bg-white/[0.06] py-3 text-[13px] font-semibold text-slate-300 ring-1 ring-inset ring-white/10"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
