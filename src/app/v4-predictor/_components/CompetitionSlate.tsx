"use client";

/**
 * Competition slate — the submit view.
 *
 * Reads the same `AutoFixtureRow[]` the existing page already fetches; it does
 * not fetch, predict, or score anything itself. The engine stays the single
 * source of predictions and this component is a reader.
 *
 * Review flags are passed in as data (`reviewReason`), NOT computed here. The
 * reasons come from the frozen facts we established outside the engine: a
 * team's live-league mismatch. Keeping them out of the component means the UI
 * cannot invent a flag, and changing the flag list never touches this file.
 */

import { useCallback, useMemo, useState } from "react";
import { MatchweekHeader } from "./MatchweekHeader";
import { PredictionCard } from "./PredictionCard";
import { OverrideSheet } from "./OverrideSheet";
import { SlateSummary } from "./SlateSummary";
import { fixtureKey, useOverrideState } from "./useOverrideState";
import { targetFor } from "./tokens";

export interface SlateRow {
  home: string;
  away: string;
  category: string;
  prediction: string;
  /** Non-null means the engine's pick is flagged for manual review. */
  reviewReason?: string | null;
}

export function CompetitionSlate({
  week,
  rows,
  deadline,
  monthlyTotal,
  monthWeeks,
}: {
  week: number;
  rows: SlateRow[];
  deadline: string | null;
  monthlyTotal: number | null;
  monthWeeks: number;
}) {
  const { overrides, setOverride, clearOverride, count } = useOverrideState(week);
  const [editing, setEditing] = useState<SlateRow | null>(null);

  const stats = useMemo(() => {
    let snipes = 0;
    let locks = 0;
    let reviews = 0;
    let maxPoints = 0;
    let atRisk = 0;
    for (const r of rows) {
      const { pts, isSnipe } = targetFor(r.category);
      maxPoints += pts;
      if (isSnipe) snipes += 1;
      else locks += 1;
      if (r.reviewReason) {
        reviews += 1;
        if (!overrides[fixtureKey(r.home, r.away)]) atRisk += pts;
      }
    }
    return { snipes, locks, reviews, maxPoints, atRisk };
  }, [rows, overrides]);

  const jump = useCallback(() => {
    document
      .querySelector('[data-tier="review"]')
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, []);

  return (
    <div className="mx-auto w-full max-w-xl px-4 pb-24">
      <MatchweekHeader
        week={week}
        deadline={deadline}
        monthlyTotal={monthlyTotal}
        monthWeeks={monthWeeks}
      />

      <SlateSummary
        total={rows.length}
        snipes={stats.snipes}
        locks={stats.locks}
        reviews={stats.reviews}
        overrides={count}
        maxPoints={stats.maxPoints}
        atRisk={stats.atRisk}
        onJumpToReview={jump}
      />

      <ul className="space-y-2">
        {rows.map((r, i) => {
          const key = fixtureKey(r.home, r.away);
          return (
            <PredictionCard
              key={key}
              index={i}
              home={r.home}
              away={r.away}
              category={r.category}
              engineLine={r.prediction}
              reviewReason={r.reviewReason}
              override={overrides[key] ?? null}
              onOverride={() => setEditing(r)}
              onRevert={() => clearOverride(key)}
            />
          );
        })}
      </ul>

      <OverrideSheet
        open={editing !== null}
        home={editing?.home ?? ""}
        away={editing?.away ?? ""}
        engineLine={editing?.prediction ?? ""}
        currentLine={
          editing
            ? overrides[fixtureKey(editing.home, editing.away)]?.scoreline ??
              editing.prediction
            : ""
        }
        reason={editing?.reviewReason ?? ""}
        onPick={(scoreline, reason) => {
          if (!editing) return;
          setOverride(fixtureKey(editing.home, editing.away), scoreline, reason);
          setEditing(null);
        }}
        onClose={() => setEditing(null)}
      />
    </div>
  );
}
