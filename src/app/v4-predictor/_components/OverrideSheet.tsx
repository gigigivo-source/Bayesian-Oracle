"use client";

/**
 * Bottom sheet for picking an alternative outcome + scoreline.
 *
 * Bottom sheet rather than a modal because the target device is a phone held
 * one-handed in Termux/mobile Chrome: the thumb reaches the bottom of the
 * screen, not the top. Every control is ≥44px tall (WCAG 2.5.5).
 *
 * Scorelines are grouped by outcome so the user answers one question at a
 * time ("who wins?") and then a much easier one ("by how much?").
 */

import { useEffect, useRef } from "react";
import {
  OUTCOME_LABEL,
  OUTCOME_LINES,
  outcomeOf,
  type Outcome,
} from "./useOverrideState";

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
  onPick: (scoreline: string, reason: string) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    // Prevent the slate scrolling behind the sheet on mobile.
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [open, onClose]);

  if (!open) return null;

  const engineOutcome = outcomeOf(engineLine);
  const preferred: Outcome[] = ["home", "draw", "away"].filter(
    (o) => o !== engineOutcome,
  ) as Outcome[];

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute inset-0 bg-slate-950/70 backdrop-blur-sm"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="override-title"
        tabIndex={-1}
        className="relative w-full max-w-md rounded-t-3xl border border-white/10 bg-[#12151d] p-5 shadow-2xl outline-none sm:rounded-3xl"
      >
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-white/15 sm:hidden" />

        <h2 id="override-title" className="text-[15px] font-bold text-white">
          {home} <span className="text-slate-500">v</span> {away}
        </h2>
        <p className="mt-1 text-[12px] text-slate-400">
          Engine picks{" "}
          <span className="font-mono font-semibold text-slate-200">{engineLine}</span>
          {reason ? <> · {reason}</> : null}
        </p>

        <div className="mt-4 space-y-3.5">
          {preferred.map((outcome) => (
            <div key={outcome}>
              <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                {OUTCOME_LABEL[outcome]}
              </p>
              <div className="grid grid-cols-4 gap-2">
                {OUTCOME_LINES[outcome].map((line) => {
                  const active = line === currentLine;
                  return (
                    <button
                      key={line}
                      type="button"
                      onClick={() => onPick(line, reason)}
                      className={`rounded-xl py-3 font-mono text-[15px] font-bold tabular-nums transition-colors ${
                        active
                          ? "bg-amber-400 text-slate-950"
                          : "bg-white/[0.05] text-slate-200 ring-1 ring-inset ring-white/10 hover:bg-white/[0.10]"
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
          className="mt-5 w-full rounded-xl bg-white/[0.06] py-3 text-[13px] font-semibold text-slate-300 ring-1 ring-inset ring-white/10 transition-colors hover:bg-white/[0.10]"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
