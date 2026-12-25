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

/** One side's recent record, as the engine saw it when it made the pick. */
export interface SideForm {
  /** Results, most recent first: "W" | "D" | "L". */
  recent: string[];
  /** Points won in the window. */
  points: number;
  /** Points per game over the window. */
  ppg: number;
  /** Consecutive matches without a win. */
  winless: number;
  /** Mean real xG created — null when the window carried no xG. */
  xgFor: number | null;
  /** Mean real xG conceded — null when the window carried no xG. */
  xgAgainst: number | null;
}

export interface SlateRow {
  home: string;
  away: string;
  /** Crest URL, or null when the feed gave none (renders initials instead). */
  homeLogo: string | null;
  awayLogo: string | null;
  category: string;
  prediction: string;
  state: "pre" | "in" | "post";
  /** Final score, only when the fixture is played. */
  actual: [number, number] | null;
  /** Exact-score target: 20 for Snipes/global EV, 10 for legacy locks. */
  targetPts: number;
  /** Non-null when the fixture is flagged for manual review. */
  reviewReason: string | null;
  /** Per-side form. Null side = no sample; the UI shows `—` and says why. */
  form: { home: SideForm | null; away: SideForm | null } | null;
  /**
   * Devigged market prices. Always null while `MARKET_BLEND_CONFIG.enabled`
   * is false — the odds fetch is skipped, so this is genuinely absent rather
   * than merely hidden.
   */
  market: { home: number; draw: number; away: number } | null;
}

interface RawTeam { name?: unknown; logo?: unknown }
interface RawForm {
  recent?: unknown; points?: unknown; ppg?: unknown;
  winless?: unknown; xgFor?: unknown; xgAgainst?: unknown;
}
interface RawFixture {
  home?: RawTeam;
  away?: RawTeam;
  state?: unknown;
  actual?: unknown;
  prediction?: unknown;
  category?: unknown;
  targetPts?: unknown;
  form?: { home?: RawForm | null; away?: RawForm | null } | null;
  market?: { home?: unknown; draw?: unknown; away?: unknown } | null;
}

function sideForm(raw: RawForm | null | undefined): SlateRow["form"] extends null ? never : SideForm | null {
  if (!raw) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const points = num(raw.points);
  const ppg = num(raw.ppg);
  if (points === null || ppg === null) return null;
  return {
    recent: Array.isArray(raw.recent) ? raw.recent.filter((r): r is string => typeof r === "string") : [],
    points,
    ppg,
    winless: num(raw.winless) ?? 0,
    xgFor: num(raw.xgFor),
    xgAgainst: num(raw.xgAgainst),
  };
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
          shaped.push({
            home,
            away,
            homeLogo: typeof fx.home?.logo === "string" ? fx.home.logo : null,
            awayLogo: typeof fx.away?.logo === "string" ? fx.away.logo : null,
            category,
            prediction,
            state,
            actual,
            targetPts:
              typeof fx.targetPts === "number" && Number.isFinite(fx.targetPts)
                ? fx.targetPts
                : prediction.startsWith("SNIPE") || category.startsWith("SNIPE:") || category === "GLOBAL EV"
                  ? 20
                  : 10,
            reviewReason: null,
            form: fx.form
              ? { home: sideForm(fx.form.home), away: sideForm(fx.form.away) }
              : null,
            market:
              fx.market &&
              typeof fx.market.home === "number" &&
              typeof fx.market.draw === "number" &&
              typeof fx.market.away === "number"
                ? { home: fx.market.home, draw: fx.market.draw, away: fx.market.away }
                : null,
          });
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
    let current = true;
    // Start after this effect commits; the loader updates its own loading state.
    void Promise.resolve().then(() => {
      if (current) void load(week);
    });
    return () => {
      current = false;
      requestRef.current += 1;
    };
  }, [week, load]);

  return { rows, resolvedWeek, loading, error, reload: () => load(week) };
}
