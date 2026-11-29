"use client";

/**
 * Local-only manual-override store.
 *
 * The V4 engine is frozen and must stay that way: nothing in this hook writes
 * back to `buildPredictions`, the route, or any config. It holds *the user's*
 * chosen outcome over the engine's, keyed by fixture, and nothing else.
 *
 * Persistence is `localStorage` so a half-finished slate survives a phone
 * screen-lock in a ground with no signal. Read/write are guarded: a browser
 * with storage disabled degrades to in-memory state, never a crash.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

export type Outcome = "home" | "draw" | "away";

export const OUTCOME_LABEL: Record<Outcome, string> = {
  home: "Home",
  draw: "Draw",
  away: "Away",
};

/** Flat scorelines offered per outcome. Deliberately short: this is a decision
 *  aid, not a correct-score sandbox, and a long list destroys glanceability. */
export const OUTCOME_LINES: Record<Outcome, string[]> = {
  home: ["1-0", "2-0", "2-1", "3-1"],
  draw: ["0-0", "1-1", "2-2"],
  away: ["0-1", "0-2", "1-2", "1-3"],
};

export function outcomeOf(scoreline: string): Outcome | null {
  const m = /^(\d+)-(\d+)$/.exec(scoreline.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const a = Number(m[2]);
  return h > a ? "home" : h < a ? "away" : "draw";
}

export interface Override {
  scoreline: string;
  reason: string;
  at: number;
}

export type OverrideMap = Record<string, Override>;

export function fixtureKey(home: string, away: string): string {
  return `${home}|${away}`;
}

const STORAGE_KEY = "v4.overrides.v1";

export function useOverrideState(setState: string | number) {
  const [overrides, setOverrides] = useState<OverrideMap>({});
  const [hydrated, setHydrated] = useState(false);

  // Key the store per matchweek so MW13 edits cannot leak into MW14.
  const scopedKey = `${STORAGE_KEY}.${setState}`;

  useEffect(() => {
    setHydrated(false);
    try {
      const raw = window.localStorage.getItem(scopedKey);
      /* eslint-disable-next-line react-hooks/set-state-in-effect -- one-time
         hydration from storage; there is no render-time source for this. */
      setOverrides(raw ? (JSON.parse(raw) as OverrideMap) : {});
    } catch {
      setOverrides({});
    }
    setHydrated(true);
  }, [scopedKey]);

  const persist = useCallback(
    (next: OverrideMap) => {
      setOverrides(next);
      try {
        window.localStorage.setItem(scopedKey, JSON.stringify(next));
      } catch {
        /* private mode / quota — in-memory only, which is fine */
      }
    },
    [scopedKey],
  );

  const setOverride = useCallback(
    (key: string, scoreline: string, reason: string) => {
      persist({ ...overrides, [key]: { scoreline, reason, at: Date.now() } });
    },
    [overrides, persist],
  );

  const clearOverride = useCallback(
    (key: string) => {
      const next = { ...overrides };
      delete next[key];
      persist(next);
    },
    [overrides, persist],
  );

  const clearAll = useCallback(() => persist({}), [persist]);

  const count = useMemo(() => Object.keys(overrides).length, [overrides]);

  return { overrides, hydrated, setOverride, clearOverride, clearAll, count };
}
