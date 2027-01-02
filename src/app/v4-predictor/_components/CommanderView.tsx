"use client";

/**
 * Paradigm B — Ultra-Minimalist Mobile Commander.
 *
 * One column, one scroll, one floating action. No sidebar, no detail page, no
 * navigation: the whole job is "scan ten cards, fix the flagged one, submit".
 *
 * Week resolution: reads `?week=` if present, otherwise lets the route decide.
 *
 * The auto-resolved week is deliberately NOT written back into the URL. Doing
 * that latched the app onto whatever week the server first returned: a single
 * transient failure made `deriveWeek` fall back, the fallback was mirrored into
 * `?week=N`, and from then on `?week=N` was authoritative forever — so the app
 * stayed 2–3 weeks stale even after the underlying fetch recovered. The live
 * week is tracked in local state only; the URL carries a week only when the
 * user explicitly picks one.
 */

import { useCallback, useMemo, useState } from "react";
import { CommanderCard } from "./CommanderCard";
import { CommanderHeader } from "./CommanderHeader";
import { OverrideSheet } from "./OverrideSheet";
import { WeekNav } from "./WeekNav";
import { useWeekNav } from "./useWeekNav";
import { fixtureKey, useOverrides } from "./useOverrides";
import { REVIEW_FLAGS } from "./reviewFlags";
import { useSlate, type SlateRow } from "./useSlate";
import { useQuoteChecks } from "./useQuoteChecks";
import { useNow } from "./useCountdown";
import { fixtureLockState, isFixtureLocked } from "./fixtureLock";
import { Scorecard } from "./Scorecard";
import { tierFor } from "./tokens";

function formatSnapshotTime(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`
    : "unknown";
}

export function CommanderView({ model = "v8" }: { model?: "v4" | "v5" | "v6" | "v8" } = {}) {
  const { weekFromUrl, goToWeek } = useWeekNav();

  /** Anchor week for "jump back to now" — see `onResolvedWeek` below. */
  const [currentWeek, setCurrentWeek] = useState<number | null>(null);

  /**
   * The URL is the single source of truth for the requested week. Holding a
   * copy in local state is what previously let the view and the address bar
   * disagree after a manual selection.
   */
  const week = weekFromUrl;

  /**
   * Track the server-derived week so "jump to now" works, but never pin it into
   * the URL. Pinning froze the app on a stale week permanently; local state
   * re-derives on every load instead.
   */
  const onResolvedWeek = useCallback((resolved: number) => {
    setCurrentWeek((prev) => (prev === null ? resolved : prev));
  }, []);

  const { rows, snapshot, resolvedWeek, loading, error, reload } = useSlate(week, onResolvedWeek, model);
  const { checkQuote, quoteFor, checkingFor } = useQuoteChecks(rows, snapshot, model);
  const activeWeek = resolvedWeek ?? week ?? 0;
  const { overrides, set, clear } = useOverrides(activeWeek, model);

  /**
   * Selecting the live week clears `?week=` instead of pinning it, so control
   * returns to the server's derivation — otherwise the app would freeze on
   * today's matchweek forever, which is the original bug in a new costume.
   */
  const selectWeek = useCallback(
    (next: number) => goToWeek(next === currentWeek ? null : next),
    [goToWeek, currentWeek],
  );
  const [editing, setEditing] = useState<string | null>(null);

  const now = useNow();
  const slate = useMemo(() => {
    const flagged = model === "v4" ? REVIEW_FLAGS[activeWeek] ?? {} : {};
    return rows.map((row) => {
      const key = fixtureKey(row.home, row.away);
      const lock = model === "v8"
        ? fixtureLockState(row, now)
        : { cutoffAt: row.cutoffAt ?? null, locked: row.locked === true };
      return { ...row, key, reviewReason: flagged[key] ?? null, ...lock };
    });
  }, [rows, activeWeek, model, now]);

  const nextFixtureCutoff = model === "v8"
    ? slate
        .filter((row) => !row.locked && row.cutoffAt)
        .map((row) => row.cutoffAt!)
        .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
    : undefined;
  const allFixturesLocked = model === "v8" &&
    slate.length > 0 && slate.every((row) => row.locked);

  const stats = useMemo(() => {
    let total = 0;
    let outstanding = 0;
    for (const row of slate) {
      if (row.status === "data_insufficient" || row.status === "unavailable") continue;
      const quote = snapshot && model === "v8" ? quoteFor(row) : null;
      const quoteBlocked = Boolean(snapshot && model === "v8" && quote?.status !== "current");
      if (quoteBlocked) {
        outstanding += 1;
        continue;
      }
      const { pts } = tierFor(row.category, row.reviewReason, row.status);
      const changed = overrides[row.key] !== undefined;
      total += pts;
      if (row.reviewReason && !changed) outstanding += 1;
    }
    return { total, outstanding };
  }, [slate, overrides, quoteFor, snapshot, model]);

  const canEditRow = useCallback((row: SlateRow & { key: string }) => {
    if (row.status !== undefined && row.status !== "ready") return false;
    if (model === "v8") {
      // Recheck at event time, not only during render: a sheet can remain open
      // across its cutoff, and a stale quote must not reopen it either.
      if (row.locked === true || isFixtureLocked(row, Date.now())) return false;
      if (!snapshot || !row.fixtureId || quoteFor(row)?.status !== "current") return false;
    }
    return true;
  }, [model, snapshot, quoteFor]);

  const editingRow = slate.find((r) => r.key === editing && canEditRow(r)) ?? null;

  const jumpToReview = () => {
    document.querySelector('[data-tier="review"]')?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
  };

  return (
    <div className="min-h-screen bg-[#0A0C10] text-slate-100">
      <CommanderHeader
        week={resolvedWeek}
        reviewsOutstanding={stats.outstanding}
        total={stats.total}
        model={model}
        deadlineIso={model === "v8" ? nextFixtureCutoff : undefined}
        deadlinePassed={model === "v8" ? allFixturesLocked : undefined}
        deadlineLabel={model === "v8" ? "Next fixture locks in" : undefined}
        lockedLabel={model === "v8" ? "All fixtures locked" : undefined}
        nav={
          <WeekNav
            week={activeWeek || null}
            currentWeek={currentWeek}
            onSelect={selectWeek}
          />
        }
      />

      <main className="pwa-footer-space mx-auto max-w-md px-4 pb-32 pt-3">
        {loading && (
          <div className="space-y-2" aria-busy="true" aria-label="Loading fixtures">
            {Array.from({ length: 6 }).map((_, i) => (
              <div
                key={i}
                className="h-[86px] animate-pulse rounded-2xl border border-white/[0.06] bg-white/[0.03]"
              />
            ))}
          </div>
        )}

        {!loading && error && (
          <div className="rounded-2xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
            <p className="font-semibold">
              {/data insufficient/i.test(error) ? "Data insufficient." : "Could not load this matchweek."}
            </p>
            <p className="mt-1 text-[12px] text-red-300/80">{error}</p>
            <button
              type="button"
              onClick={reload}
              className="mt-3 rounded-lg bg-red-500/20 px-3 py-2 text-[12px] font-bold text-red-100 ring-1 ring-inset ring-red-400/40"
            >
              Try again
            </button>
          </div>
        )}

        {!loading && !error && slate.length === 0 && (
          <p className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-4 text-sm text-slate-400">
            No fixtures scheduled for this matchweek yet.
          </p>
        )}

        {!loading && !error && model === "v8" && snapshot && (
          <div
            className="mb-3 rounded-xl border border-cyan-400/20 bg-cyan-500/[0.06] p-3 text-[11px] leading-relaxed text-cyan-100"
            data-testid="v8-snapshot-lock"
          >
            <p className="font-bold">
              {snapshot.locked
                ? `Snapshot generation frozen at ${formatSnapshotTime(snapshot.cutoffAt)}.`
                : `Snapshot generated at ${formatSnapshotTime(snapshot.generatedAt)}.`}
            </p>
            <p className="mt-0.5 text-cyan-200/80">
              {snapshot.locked
                ? "Each fixture locks individually at kickoff minus 1 hour."
                : snapshot.nextUpdateAt
                  ? `Next snapshot update at ${formatSnapshotTime(snapshot.nextUpdateAt)}.`
                  : "Next update unavailable."}
            </p>
            <p className="mt-1 font-mono text-[9px] text-cyan-300/60">Snapshot {snapshot.id}</p>
          </div>
        )}

        {!loading && !error && slate.length > 0 && (
          <ul className="space-y-2">
            {slate.map((row, i) => (
              <CommanderCard
                key={row.key}
                index={i}
                model={model}
                home={row.home}
                away={row.away}
                homeLogo={row.homeLogo}
                awayLogo={row.awayLogo}
                state={row.state}
                kickoffAt={row.kickoffAt}
                cutoffAt={row.cutoffAt}
                locked={row.locked}
                actual={row.actual}
                category={row.category}
                engineLine={row.prediction}
                status={row.status}
                insufficientReason={row.insufficientReason}
                v8={row.v8}
                superSport={row.superSport}
                source={row.source}
                reviewReason={row.reviewReason}
                quote={quoteFor(row)}
                quoteRequired={model === "v8" && Boolean(snapshot)}
                quoteChecking={checkingFor(row)}
                onCheckQuote={() => { void checkQuote(row); }}
                override={overrides[row.key] ?? null}
                onChange={() => {
                  if (canEditRow(row)) setEditing(row.key);
                }}
                onRevert={() => {
                  if (model !== "v8" || (!row.locked && !isFixtureLocked(row, Date.now()))) {
                    clear(row.key);
                  }
                }}
              />
            ))}
          </ul>
        )}

        {/* The weekly result. On a phone this is the answer to "how did last
            week go", so it sits under the cards rather than behind a toggle. */}
        {!loading && !error && <Scorecard rows={slate} />}
      </main>

      {slate.length > 0 && (
        <div className="safe-bottom fixed inset-x-0 bottom-0 z-20 border-t border-white/[0.07] bg-[#0A0C10]/92 backdrop-blur-xl">
          <div className="mx-auto flex max-w-md items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-slate-500">
                Slate
              </p>
              <p className="mt-0.5 text-[13px] font-bold text-white">
                {slate.length} fixtures ·{" "}
                <span className="text-amber-300">{stats.total} pts</span>
                {stats.outstanding > 0 && (
                  <span className="ml-1 font-semibold text-orange-300">
                    · {stats.outstanding} flagged
                  </span>
                )}
              </p>
            </div>
            {stats.outstanding > 0 && (
              <button
                type="button"
                onClick={jumpToReview}
                className="rounded-xl bg-orange-500/20 px-3 py-2.5 text-[12px] font-bold text-orange-100 ring-1 ring-inset ring-orange-400/40"
              >
                Review
              </button>
            )}
          </div>
        </div>
      )}

      <OverrideSheet
        open={editingRow !== null}
        home={editingRow?.home ?? ""}
        away={editingRow?.away ?? ""}
        engineLine={editingRow?.prediction ?? ""}
        currentLine={editingRow ? overrides[editingRow.key]?.scoreline ?? editingRow.prediction : ""}
        reason={editingRow?.reviewReason ?? ""}
        form={editingRow?.form ?? null}
        market={editingRow?.market ?? null}
        model={model}
        kickoffAt={editingRow?.kickoffAt}
        cutoffAt={editingRow?.cutoffAt ?? null}
        locked={editingRow?.locked ?? true}
        targetPts={editingRow?.targetPts ?? 10}
        onPick={(line) => {
          if (!editingRow || !canEditRow(editingRow)) {
            setEditing(null);
            return;
          }
          set(editingRow.key, line, editingRow.reviewReason ?? "");
          setEditing(null);
        }}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}
