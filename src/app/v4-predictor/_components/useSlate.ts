"use client";

/**
 * Fetches one matchweek's slate from `/api/v4-predictor/auto`.
 *
 * The route derives the current week server-side, so the page never has to
 * guess one. When the caller passes no week the response's `week` field is the
 * authority, and `onResolvedWeek` fires so the page can reflect it in the URL.
 *
 * Fixtures are *not* predicted here — the route already ran the engine. This
 * hook only shapes the payload for display.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export interface SlateRow {
  home: string;
  away: string;
  category: string;
  prediction: string;
  state: "pre" | "in" | "post";
  actual: [number, number] | null;
  /** Non-null when the fixture is flagged for manual review. */
  reviewReason: string | null;
  /** Last-5 results for the home side ("WWLDL") when the source supplies it. */
  form?: string;
}

interface RawTeam { name?: unknown; logo?: unknown }
interface RawFixture {
  home?: RawTeam;
  away?: RawTeam;
  state?: unknown;
  actual?: unknown;
  prediction?: unknown;
  category?: unknown;
}

function team(raw: RawTeam | undefined): string | null {
  return typeof raw?.name === "string" && raw.name ? raw.name : null;
}

export function useSlate(week: number | null, onResolvedWeek?: (week: number) => void) {
  const [rows, setRows] = useState<SlateRow[]>([]);
  const [resolvedWeek, setResolvedWeek] = useState<number | null>(week);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(
    async (target: number | null) => {
      const id = ++requestRef.current;
      setLoading(true);
      setError(null);
      try {
        const url = target === null
          ? "/api/v4-predictor/auto"
          : `/api/v4-predictor/auto?week=${target}`;
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as {
          week?: unknown;
          fixtures?: unknown;
          error?: unknown;
        };
        if (id !== requestRef.current) return;
        if (typeof data.error === "string") throw new Error(data.error);

        const returnedWeek =
          typeof data.week === "number" && Number.isInteger(data.week) ? data.week : null;
        if (returnedWeek !== null) {
          setResolvedWeek(returnedWeek);
          onResolvedWeek?.(returnedWeek);
        }

        const raw = Array.isArray(data.fixtures) ? (data.fixtures as RawFixture[]) : [];
        const shaped: SlateRow[] = [];
        for (const fx of raw) {
          const home = team(fx.home);
          const away = team(fx.away);
          if (!home || !away) continue;
          const prediction = typeof fx.prediction === "string" ? fx.prediction : "—";
          const category = typeof fx.category === "string" ? fx.category : "LOCK: Unknown";
          const state =
            fx.state === "post" || fx.state === "in" ? fx.state : ("pre" as const);
          const actual = Array.isArray(fx.actual) && fx.actual.length === 2
            ? ([Number(fx.actual[0]), Number(fx.actual[1])] as [number, number])
            : null;
          shaped.push({ home, away, category, prediction, state, actual, reviewReason: null });
        }
        setRows(shaped);
      } catch (caught) {
        if (id !== requestRef.current) return;
        setError(caught instanceof Error ? caught.message : "Could not load fixtures.");
        setRows([]);
      } finally {
        if (id === requestRef.current) setLoading(false);
      }
    },
    [onResolvedWeek],
  );

  useEffect(() => {
    void load(week);
  }, [week, load]);

  return { rows, resolvedWeek, loading, error, reload: () => load(week) };
}
