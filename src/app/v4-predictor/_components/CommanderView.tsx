"use client";

/**
 * Paradigm B — Ultra-Minimalist Mobile Commander.
 *
 * One column, one scroll, one floating action. No sidebar, no detail page, no
 * navigation: the whole job is "scan ten cards, fix the flagged one, submit".
 *
 * Week resolution: reads `?week=` if present, otherwise lets the route decide
 * and mirrors the answer back into the URL so the page is shareable and a
 * refresh lands on the same slate.
 */

import { useCallback, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CommanderCard } from "./CommanderCard";
import { InstallBanner } from "./InstallBanner";
import { CommanderHeader } from "./CommanderHeader";
import { OverrideSheet } from "./OverrideSheet";
import { fixtureKey, useOverrides } from "./useOverrides";
import { REVIEW_FLAGS } from "./reviewFlags";
import { useSlate } from "./useSlate";
import { tierFor } from "./tokens";

const WEEK_PARAM = "week";

export function CommanderView() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const weekFromUrl = useMemo(() => {
    const raw = params.get(WEEK_PARAM);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 38 ? n : null;
  }, [params]);

  const [week, setWeek] = useState<number | null>(weekFromUrl);

  // Keep a deep-linked week in sync when the user navigates back/forward.
  const onResolvedWeek = useCallback(
    (resolved: number) => {
      if (weekFromUrl === resolved) return;
      const next = new URLSearchParams(Array.from(params.entries()));
      next.set(WEEK_PARAM, String(resolved));
      router.replace(`${pathname}?${next.toString()}`, { scroll: false });
    },
    [params, pathname, router, weekFromUrl],
  );

  const { rows, resolvedWeek, loading, error, reload } = useSlate(week, onResolvedWeek);
  const activeWeek = resolvedWeek ?? week ?? 0;
  const { overrides, set, clear } = useOverrides(activeWeek);
  const [editing, setEditing] = useState<string | null>(null);

  const flagged = REVIEW_FLAGS[activeWeek] ?? {};

  const slate = useMemo(
    () =>
      rows.map((row) => {
        const key = fixtureKey(row.home, row.away);
        return { ...row, key, reviewReason: flagged[key] ?? null };
      }),
    [rows, flagged],
  );

  const stats = useMemo(() => {
    let total = 0;
    let outstanding = 0;
    for (const row of slate) {
      const { pts } = tierFor(row.category, row.reviewReason);
      const changed = overrides[row.key] !== undefined;
      total += pts;
      if (row.reviewReason && !changed) outstanding += 1;
    }
    return { total, outstanding };
  }, [slate, overrides]);

  const editingRow = slate.find((r) => r.key === editing) ?? null;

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
      />

      <main className="pwa-footer-space mx-auto max-w-md px-4 pb-32 pt-3">
        <InstallBanner />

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
            <p className="font-semibold">Could not load this matchweek.</p>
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

        {!loading && !error && slate.length > 0 && (
          <ul className="space-y-2">
            {slate.map((row, i) => (
              <CommanderCard
                key={row.key}
                index={i}
                home={row.home}
                away={row.away}
                category={row.category}
                engineLine={row.prediction}
                reviewReason={row.reviewReason}
                override={overrides[row.key] ?? null}
                onChange={() => setEditing(row.key)}
                onRevert={() => clear(row.key)}
              />
            ))}
          </ul>
        )}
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
