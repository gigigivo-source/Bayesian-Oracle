"use client";

/**
 * Manual overrides — local only.
 *
 * Holds the user's chosen scoreline *over* the engine's, keyed by fixture and
 * scoped per matchweek. It never writes back to the engine, the route, or
 * `COMPETITION_CONFIG`; the engine's pick stays intact underneath and is shown
 * struck through on any overridden card.
 *
 * Persisted to localStorage so a half-finished slate survives a screen lock on
 * a phone with no signal. Every storage call is guarded: private-browsing or a
 * full quota degrades to in-memory state instead of throwing.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

export type Outcome = "home" | "draw" | "away";

export const OUTCOME_LABEL: Record<Outcome, string> = {
  home: "Home",
  draw: "Draw",
  away: "Away",
};

/** Offered scorelines per outcome. Short on purpose: a long list kills speed. */
export const OUTCOME_LINES: Record<Outcome, readonly string[]> = {
  home: ["1-0", "2-0", "2-1", "3-1"],
  draw: ["0-0", "1-1", "2-2"],
  away: ["0-1", "0-2", "1-2", "1-3"],
};

export function outcomeOf(scoreline: string): Outcome | null {
  const m = /^(\d+)-(\d+)$/.exec(scoreline.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const a = Number(m[2]);
  if (h === a) return "draw";
  return h > a ? "home" : "away";
}

export interface Override {
  scoreline: string;
  /** Why the user changed it — the review reason shown on the card. */
  reason: string;
  at: number;
}

export type OverrideMap = Record<string, Override>;

export const fixtureKey = (home: string, away: string) => `${home}|${away}`;

const KEY = "v4.competition.overrides.v1";

export function useOverrides(week: number, model: "v4" | "v5" | "v6" | "v8" = "v8") {
  const [overrides, setOverrides] = useState<OverrideMap>({});
  const storageKey = `${model === "v4" ? KEY : `${model}.competition.overrides.v1`}.${week}`;

  useEffect(() => {
    const loadOverrides = window.setTimeout(() => {
      try {
        const raw = window.localStorage.getItem(storageKey);
        setOverrides(raw ? (JSON.parse(raw) as OverrideMap) : {});
      } catch {
        setOverrides({});
      }
    }, 0);
    return () => window.clearTimeout(loadOverrides);
  }, [storageKey]);

  const commit = useCallback(
    (next: OverrideMap) => {
      setOverrides(next);
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        /* storage unavailable — memory only */
      }
    },
    [storageKey],
  );

  const set = useCallback(
    (key: string, scoreline: string, reason: string) =>
      commit({ ...overrides, [key]: { scoreline, reason, at: Date.now() } }),
    [overrides, commit],
  );

  const clear = useCallback(
    (key: string) => {
      const next = { ...overrides };
      delete next[key];
      commit(next);
    },
    [overrides, commit],
  );

  const count = useMemo(() => Object.keys(overrides).length, [overrides]);

  return { overrides, set, clear, count };
}
