"use client";

/**
 * Paradigm A — Pro Analytics Dashboard.
 *
 * The same data as the commander view, arranged for a wider screen and a longer
 * look: a persistent matchweek rail on the left, KPI tiles across the top, and
 * a dense table where every row can still be overridden.
 *
 * It shares `useSlate`, `useOverrides`, `reviewFlags` and `tokens` with
 * Paradigm B. Only the arrangement differs — one source of truth for data,
 * two presentations.
 */

import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import { tierFor, TIER } from "../../_components/tokens";
import { fixtureKey, useOverrides } from "../../_components/useOverrides";
import { REVIEW_FLAGS } from "../../_components/reviewFlags";
import { useSlate, type SlateRow } from "../../_components/useSlate";
import { calculateScore, type Actual, type Prediction } from "@/lib/v4-predictor";
import { useCountdown, formatRemaining } from "../../_components/useCountdown";
import { COMPETITION_CONFIG, isSet } from "../../competition.config";
import { OverrideSheet } from "../../_components/OverrideSheet";
import { Sparkline } from "./Sparkline";
import { Scorecard } from "../../_components/Scorecard";
import { WeekNav } from "../../_components/WeekNav";
import { useWeekNav } from "../../_components/useWeekNav";

const WEEKS = Array.from({ length: 38 }, (_, i) => i + 1);

function isReadyRow(row: SlateRow): boolean {
  return !row.status || row.status === "ready";
}

/**
 * Match status. Same three states the original dashboard showed, so the reason a
 * score is or is not present is always visible.
 */
function StatusBadge({ state }: { state: "pre" | "in" | "post" }) {
  if (state === "post") {
    return (
      <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.08em] text-slate-300">
        FT
      </span>
    );
  }
  if (state === "in") {
    return (
      <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.08em] text-red-400">
        LIVE
      </span>
    );
  }
  return (
    <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.08em] text-amber-400">
      UPCOMING
    </span>
  );
}

/**
 * Points actually earned.
 *
 * Delegates to the engine's `calculateScore` — the same function the scorecard
 * has always used — instead of reimplementing the rule here. An earlier version
 * of this cell scaled points by the row's stake (full for exact, half for the
 * right outcome), which is NOT how the competition scores: `calculateScore`
 * pays a flat 20 for an exact scoreline, 10 for the correct outcome and 0 for a
 * miss, whichever tier the pick came from. That bug is why this delegates.
 *
 * `total` is null when the fixture is unplayed, which is also why an em dash is
 * shown rather than a zero: 0 means "missed", not "not yet known".
 */
function EarnedCell({ row }: { row: SlateRow }) {
  if (!isReadyRow(row) || !row.actual || row.state !== "post") {
    return <span className="text-slate-600">—</span>;
  }
  const prediction: Prediction = {
    Match: `${row.home} vs ${row.away}`,
    Category: row.category,
    Prediction: row.prediction,
    Target_Pts: row.targetPts,
  };
  const [scored] = calculateScore([prediction], [row.actual as Actual]);
  const points = scored[0]?.Points ?? 0;
  const cls = points === 20 ? "text-emerald-300" : points === 10 ? "text-amber-300" : "text-red-400";
  return <span className={`font-bold ${cls}`}>{points}</span>;
}


/**
 * The engine's own `MissReason`, for rows that scored below full marks.
 * `calculateScore` distinguishes "wrong outcome" from "right outcome, wrong
 * scoreline" — a distinction that tells the user whether the model misread the
 * match or merely missed the exact line, so it is shown rather than collapsed.
 */
function MissReason({ row }: { row: SlateRow }) {
  if (!isReadyRow(row) || !row.actual || row.state !== "post") return null;
  const prediction: Prediction = {
    Match: `${row.home} vs ${row.away}`,
    Category: row.category,
    Prediction: row.prediction,
    Target_Pts: row.targetPts,
  };
  const [scored] = calculateScore([prediction], [row.actual as Actual]);
  const reason = scored[0]?.MissReason ?? "—";
  if (reason === "—") return null;
  return (
    <span className="mt-0.5 block text-[9px] font-semibold uppercase tracking-[0.04em] text-red-400/80">
      {reason.replace("❌ MISS: ", "")}
    </span>
  );
}

/** Points per game for both sides; `—` when neither has a sample. */
function PpgCell({ form }: { form: SlateRow["form"] }) {
  const h = form?.home?.ppg;
  const a = form?.away?.ppg;
  if (h === undefined && a === undefined) return <span className="text-slate-600">—</span>;
  const show = (v: number | undefined) => (v === undefined ? "—" : v.toFixed(2));
  return (
    <span>
      {show(h)} <span className="text-slate-600">/</span> {show(a)}
    </span>
  );
}

/**
 * Real xG for and against. Missing xG is reported as `—` rather than as zero,
 * because "no sample" and "expected zero goals" are different claims.
 */
function XgCell({ form }: { form: SlateRow["form"] }) {
  if (!form) return <span className="text-slate-600">—</span>;
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v.toFixed(2));
  return (
    <span>
      {fmt(form.home?.xgFor)}/{fmt(form.away?.xgFor)}
    </span>
  );
}



function Kpi({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-3">
      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-slate-500">{label}</p>
      <p className="mt-1 font-mono text-[24px] font-black leading-none tabular-nums text-white">
        {value}
      </p>
      {sub && <p className="mt-1 text-[11px] leading-tight text-slate-500">{sub}</p>}
    </div>
  );
}

export function AnalyticsView({ initialWeek }: { initialWeek: number | null }) {
  /**
   * Week lives in the URL, like the Commander view. Previously this was local
   * state seeded from `searchParams` and never written back, so a selected week
   * could not be refreshed, shared, or linked — and the two paradigms could
   * disagree about which week was open.
   */
  const { weekFromUrl, goToWeek } = useWeekNav();
  const week = weekFromUrl ?? initialWeek;
  const [currentWeek, setCurrentWeek] = useState<number | null>(null);

  const onResolvedWeek = useCallback(
    (resolved: number) => {
      setCurrentWeek((prev) => (prev === null && weekFromUrl === null ? resolved : prev));
    },
    [weekFromUrl],
  );

  // The analytics page is explicitly a V4 historical view; the main commander
  // defaults to V8 and must not reroute this page.
  const { rows, resolvedWeek, loading, error, reload } = useSlate(week, onResolvedWeek, "v4");

  const selectWeek = useCallback(
    (next: number) => goToWeek(next === currentWeek ? null : next),
    [goToWeek, currentWeek],
  );
  const activeWeek = resolvedWeek ?? week ?? 0;
  const { overrides, set, clear } = useOverrides(activeWeek, "v4");
  const [editing, setEditing] = useState<string | null>(null);
  const remaining = useCountdown(COMPETITION_CONFIG.deadlineIso);

  const slate = useMemo(() => {
    const flagged = REVIEW_FLAGS[activeWeek] ?? {};
    return rows.map((row) => {
      const key = fixtureKey(row.home, row.away);
      return { ...row, key, reviewReason: flagged[key] ?? null };
    });
  }, [rows, activeWeek]);

  const stats = useMemo(() => {
    let max = 0;
    let snipes = 0;
    let review = 0;
    let outstanding = 0;
    for (const row of slate) {
      if (!isReadyRow(row)) continue;
      const { pts, tier } = tierFor(row.category, row.reviewReason, row.status);
      max += pts;
      if (tier === "snipe") snipes += 1;
      if (row.reviewReason) {
        review += 1;
        if (!overrides[row.key]) outstanding += 1;
      }
    }
    return { max, snipes, review, outstanding };
  }, [slate, overrides]);

  const editingRow = slate.find((r) => r.key === editing && isReadyRow(r)) ?? null;

  return (
    <div className="min-h-screen bg-[#0F1117] text-slate-100">
      <div className="mx-auto flex max-w-[1400px]">
        {/* rail */}
        <aside className="sticky top-0 hidden h-screen w-[104px] shrink-0 overflow-y-auto border-r border-white/[0.07] px-2 py-4 md:block">
          <p className="mb-2 px-2 text-[10px] font-bold uppercase tracking-[0.12em] text-slate-600">
            Weeks
          </p>
          {WEEKS.map((w) => {
            const active = w === resolvedWeek;
            return (
              <button
                key={w}
                type="button"
                onClick={() => selectWeek(w)}
                className={`mb-0.5 flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-[12px] font-semibold tabular-nums transition-colors ${
                  active
                    ? "bg-amber-400/15 text-amber-300 ring-1 ring-inset ring-amber-400/30"
                    : "text-slate-500 hover:bg-white/[0.05] hover:text-slate-200"
                }`}
              >
                <span>MW{w}</span>
                {active && <span aria-hidden className="text-[9px]">▸</span>}
              </button>
            );
          })}
        </aside>

        {/* main */}
        <main className="min-w-0 flex-1 px-4 py-5 sm:px-6">
          <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
            <div>
              {/* The original page carried a "← Oracle" pill back to the app
                  root; neither rebuilt view had one, so both were dead ends. */}
              <Link
                href="/"
                className="mb-1.5 inline-flex items-center rounded-full border border-white/[0.10] bg-white/[0.04] px-2.5 py-1 text-[10px] font-bold text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white"
              >
                ← Oracle
              </Link>
              <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">
                V4 Predictor · Pro Analytics
              </p>
              <h1 className="mt-0.5 text-[26px] font-black leading-none tracking-tight text-white">
                Matchweek {resolvedWeek ?? "—"}
              </h1>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {/* The rail above is `hidden md:block`, so on a phone this is the
                  only way to change week at all. */}
              <div className="md:hidden">
                <WeekNav
                  week={activeWeek || null}
                  currentWeek={currentWeek}
                  onSelect={selectWeek}
                  size="sm"
                />
              </div>
              {remaining && (
                <span
                  role="timer"
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] font-bold tabular-nums ring-1 ring-inset ${
                    remaining.passed
                      ? "bg-red-500/10 text-red-300 ring-red-400/25"
                      : "bg-white/[0.04] text-slate-300 ring-white/[0.08]"
                  }`}
                >
                  {remaining.passed ? "Deadline passed" : `Locks in ${formatRemaining(remaining)}`}
                </span>
              )}
              <Link
                href="/v8-predictor"
                className="rounded-lg bg-white/[0.06] px-3 py-1.5 text-[11px] font-bold text-slate-300 ring-1 ring-inset ring-white/10 hover:bg-white/[0.10]"
              >
                Commander view →
              </Link>
            </div>
          </div>

          <div className="mb-5 grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            <Kpi label="Max points" value={String(stats.max)} sub={`${slate.length} fixtures`} />
            <Kpi label="Snipes" value={String(stats.snipes)} sub="20 pts each" />
            <Kpi
              label="Review"
              value={String(stats.review)}
              sub={stats.outstanding > 0 ? `${stats.outstanding} outstanding` : "all handled"}
            />
            <Kpi
              label="Month"
              value={isSet(COMPETITION_CONFIG.runningTotalPts) ? String(COMPETITION_CONFIG.runningTotalPts) : "—"}
              sub="points banked"
            />
          </div>

          {loading && (
            <div className="space-y-1.5" aria-busy="true">
              {Array.from({ length: 8 }).map((_, i) => (
                <div key={i} className="h-12 animate-pulse rounded-lg bg-white/[0.03]" />
              ))}
            </div>
          )}

          {!loading && error && (
            <div className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
              <p className="font-semibold">{error}</p>
              <button
                type="button"
                onClick={reload}
                className="mt-2 rounded-lg bg-red-500/20 px-3 py-1.5 text-[12px] font-bold text-red-100 ring-1 ring-inset ring-red-400/40"
              >
                Try again
              </button>
            </div>
          )}

          {/* The original page carried a way back to the app root. Restored:
              neither rebuilt view had one, so both were dead ends. */}
          {!loading && !error && slate.length === 0 && (
            <p className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-6 text-center text-[13px] text-slate-400">
              No fixtures found for this matchweek.
            </p>
          )}

          {!loading && !error && slate.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-white/[0.07]">
              <table className="w-full min-w-[720px] text-left text-[13px]">
                <thead>
                  <tr className="border-b border-white/[0.07] text-[10px] uppercase tracking-[0.10em] text-slate-500">
                    <th className="px-3 py-2 font-bold">Status</th>
                    <th className="px-3 py-2 font-bold">Tier</th>
                    <th className="px-3 py-2 font-bold">Fixture</th>
                    <th className="px-3 py-2 font-bold">Category</th>
                    <th className="px-3 py-2 text-right font-bold">Pick</th>
                    <th className="px-3 py-2 text-right font-bold">Actual</th>
                    <th className="px-3 py-2 text-right font-bold">Pts</th>
                    <th className="px-3 py-2 text-right font-bold">Earned</th>
                    <th className="px-3 py-2 text-center font-bold">Form</th>
                    <th className="px-3 py-2 text-right font-bold">PPG</th>
                    <th className="px-3 py-2 text-right font-bold">xG</th>
                    <th className="px-3 py-2 text-right font-bold">Market</th>
                    <th className="px-3 py-2 text-right font-bold"> </th>
                  </tr>
                </thead>
                <tbody>
                  {slate.map((row) => {
                    const { tier, pts, label } = tierFor(row.category, row.reviewReason, row.status);
                    const style = TIER[tier];
                    const ready = isReadyRow(row);
                    const override = ready ? overrides[row.key] : undefined;
                    const changed = ready && Boolean(override) && override!.scoreline !== row.prediction;
                    return (
                      <tr
                        key={row.key}
                        className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02]"
                        data-tier={tier}
                      >
                        <td className="px-3 py-2">
                          <StatusBadge state={row.state} />
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block rounded px-1.5 py-0.5 text-[9px] font-black uppercase tracking-[0.10em] ${style.badge}`}
                          >
                            {tier === "review" ? "REVIEW" : tier === "snipe" ? "SNIPE" : "LOCK"}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-semibold text-white">
                          {row.home}
                          <span className="mx-1.5 font-normal text-slate-600">v</span>
                          {row.away}
                          {row.reviewReason && (
                            <p className="mt-0.5 max-w-[420px] text-[11px] font-normal leading-snug text-orange-200/90">
                              ⚠ {row.reviewReason}
                            </p>
                          )}
                        </td>
                        <td className={`px-3 py-2 text-[12px] ${style.sub}`}>{label}</td>
                        <td className="px-3 py-2 text-right">
                          <span
                            className={`font-mono text-[16px] font-black tabular-nums ${
                              changed ? "text-white" : style.score
                            }`}
                          >
                            {override?.scoreline ?? row.prediction}
                          </span>
                          {changed && (
                            <span className="ml-1.5 font-mono text-[10px] text-slate-500 line-through">
                              {row.prediction}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums text-slate-300">
                          {row.actual ? `${row.actual[0]}-${row.actual[1]}` : "—"}
                        </td>
                        <td className={`px-3 py-2 text-right font-bold tabular-nums ${style.score}`}>
                          {pts}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums">
                          <EarnedCell row={row} />
                          <MissReason row={row} />
                        </td>
                        <td className="px-3 py-2 text-center">
                          <div className="flex flex-col items-center gap-0.5">
                            <Sparkline form={row.form?.home?.recent.join("") ?? ""} label={row.home} />
                            <Sparkline form={row.form?.away?.recent.join("") ?? ""} label={row.away} />
                          </div>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-300">
                          <PpgCell form={row.form} />
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-400">
                          <XgCell form={row.form} />
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-500">
                          {/* Market is gated off, so this is a reason, not a dash
                              with no explanation. */}
                          <span title="Market overlay disabled (MARKET_BLEND_CONFIG.enabled = false); odds are not fetched.">
                            —
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          {!ready ? (
                            <span className="rounded-md px-2 py-1 text-[10px] font-bold uppercase text-slate-500 ring-1 ring-inset ring-white/10">
                              No pick
                            </span>
                          ) : changed ? (
                            <button
                              type="button"
                              onClick={() => clear(row.key)}
                              className="text-[11px] font-semibold text-slate-400 underline decoration-slate-600 underline-offset-2"
                            >
                              Revert
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setEditing(row.key)}
                              className="rounded-md px-2 py-1 text-[11px] font-bold text-slate-500 ring-1 ring-inset ring-white/10 hover:text-white"
                            >
                              Change
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!loading && !error && <Scorecard rows={slate} />}
        </main>
      </div>

      <OverrideSheet
        open={editingRow !== null}
        home={editingRow?.home ?? ""}
        away={editingRow?.away ?? ""}
        engineLine={editingRow?.prediction ?? ""}
        currentLine={editingRow ? overrides[editingRow.key]?.scoreline ?? editingRow.prediction : ""}
        reason={editingRow?.reviewReason ?? ""}
        form={editingRow?.form ?? null}
        targetPts={editingRow?.targetPts ?? 10}
        onPick={(line) => {
          if (!editingRow) return;
          set(editingRow.key, line, editingRow.reviewReason ?? "");
          setEditing(null);
        }}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}
