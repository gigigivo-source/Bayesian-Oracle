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
import type { SideForm, SlateRow } from "./useSlate";
import {
  OUTCOME_LABEL,
  OUTCOME_LINES,
  outcomeOf,
  type Outcome,
} from "./useOverrides";
import { useNow } from "./useCountdown";
import { fixtureLockState, isFixtureLocked } from "./fixtureLock";

export function OverrideSheet({
  open,
  home,
  away,
  engineLine,
  currentLine,
  reason,
  form,
  market = null,
  model = "v4",
  kickoffAt,
  cutoffAt,
  locked: lockedProp,
  targetPts,
  onPick,
  onClose,
}: {
  open: boolean;
  home: string;
  away: string;
  engineLine: string;
  currentLine: string;
  reason: string;
  /**
   * Per-side form and xG. On a phone these do not fit on the card, so the
   * sheet — which the user opens before every manual decision — is where they
   * live. Omitted on a narrow card would mean the evidence behind a pick was
   * unreachable at the moment the pick is being overridden.
   */
  form: SlateRow["form"];
  /** V8's independent named-book quote; legacy V4/V5 rows may have none. */
  market?: SlateRow["market"];
  /** Select the evidence contract instead of relabelling V8 as legacy V4. */
  model?: "v4" | "v5" | "v6" | "v8";
  /** Lock inputs are rechecked even if this sheet was opened before cutoff. */
  kickoffAt?: string;
  cutoffAt?: string | null;
  locked?: boolean;
  /** Points at stake, so the sheet states what the decision is worth. */
  targetPts: number;
  onPick: (scoreline: string) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const now = useNow();
  const lockInput = { kickoffAt, cutoffAt, locked: lockedProp };
  const lock = model === "v8"
    ? fixtureLockState(lockInput, now)
    : { cutoffAt: cutoffAt ?? null, locked: false };
  const locked = model === "v8" && lock.locked;

  useEffect(() => {
    // Closing here covers the case where the cutoff passes while the sheet is
    // already open; option buttons also remain disabled as a second guard.
    if (open && locked) onClose();
  }, [open, locked, onClose]);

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

  const pick = (line: string) => {
    if (locked || (model === "v8" && isFixtureLocked(lockInput, Date.now()))) {
      onClose();
      return;
    }
    onPick(line);
  };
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
        {locked && (
          <p role="alert" className="mt-2 rounded-md bg-red-500/10 px-2 py-1.5 text-[11px] leading-snug text-red-200">
            This fixture is locked. Its causal cutoff has passed; no override can be applied.
          </p>
        )}

        <SheetEvidence form={form} market={market} model={model} targetPts={targetPts} />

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
                      onClick={() => pick(line)}
                      disabled={locked}
                      className={`rounded-xl py-3 font-mono text-[15px] font-bold tabular-nums transition-colors disabled:opacity-40 ${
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

/**
 * The evidence behind the engine's pick, shown in the sheet.
 *
 * Every value is reported or explicitly marked absent. `—` with a reason is
 * used rather than 0, because "no sample" and "measured zero" are different
 * claims and conflating them would be inventing data.
 */
function SheetEvidence({
  form,
  market,
  model,
  targetPts,
}: {
  form: SlateRow["form"];
  market: SlateRow["market"];
  model: "v4" | "v5" | "v6" | "v8";
  targetPts: number;
}) {
  if (model === "v8") {
    return (
      <div className="mt-2 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-2" data-testid="v8-sheet-evidence">
        <div className="flex items-center justify-between">
          <p className="text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
            V8 causal evidence
          </p>
          <p className="text-[10px] font-bold text-slate-400">
            {targetPts} pts at stake
          </p>
        </div>
        <p className="mt-1.5 text-[10px] leading-snug text-slate-400">
          Ten pre-match team observations and a timestamped same-book market quote are required.
          Legacy rolling form is not an input to V8.
        </p>
        <p className="mt-1.5 text-[10px] leading-snug text-slate-500">
          {market
            ? `Market: ${market.bookmaker ?? "named book"} · ${market.home.toFixed(2)} / ${market.draw.toFixed(2)} / ${market.away.toFixed(2)}${market.observedAt ? ` · ${market.observedAt}` : ""}`
            : "Market unavailable — no pick"}
        </p>
      </div>
    );
  }

  const side = (label: string, f: SideForm | null) => (
    <div className="flex items-baseline justify-between gap-2 py-0.5">
      <span className="w-6 shrink-0 text-[10px] font-bold uppercase tracking-[0.08em] text-slate-500">
        {label}
      </span>
      {f ? (
        <span className="flex-1 text-right font-mono text-[11px] tabular-nums text-slate-300">
          <span className="tracking-[0.14em] text-slate-200">{f.recent.join("") || "—"}</span>
          <span className="text-slate-600"> · </span>
          {f.points}pts
          <span className="text-slate-600"> · </span>
          {f.ppg.toFixed(2)}ppg
          <span className="text-slate-600"> · </span>
          xG {f.xgFor === null ? "—" : f.xgFor.toFixed(2)}/{f.xgAgainst === null ? "—" : f.xgAgainst.toFixed(2)}
          {f.winless > 0 && (
            <>
              <span className="text-slate-600"> · </span>
              <span className="text-orange-300">{f.winless} winless</span>
            </>
          )}
        </span>
      ) : (
        <span className="flex-1 text-right text-[11px] text-slate-600">
          — no form sample in the window
        </span>
      )}
    </div>
  );

  return (
    <div className="mt-2 rounded-lg border border-white/[0.07] bg-white/[0.02] px-2.5 py-2">
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-black uppercase tracking-[0.12em] text-slate-500">
          Evidence
        </p>
        <p className="text-[10px] font-bold text-slate-400">
          {targetPts} pts at stake
        </p>
      </div>
      <div className="mt-1">
        {side("H", form?.home ?? null)}
        {side("A", form?.away ?? null)}
      </div>
      <p className="mt-1.5 text-[10px] leading-snug text-slate-600">
        Market odds are not shown: the market overlay is disabled
        (MARKET_BLEND_CONFIG.enabled = false), so no prices are fetched.
      </p>
    </div>
  );
}
