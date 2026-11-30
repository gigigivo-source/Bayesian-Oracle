"use client";

/**
 * Matchweek state + URL sync, shared by both paradigms.
 *
 * Three behaviours, all of which matter:
 *
 *   1. Auto-derive on first load. With no `?week=` the route resolves the live
 *      week server-side; the page mirrors the answer into the URL so a refresh
 *      or a shared link lands on the same slate.
 *
 *   2. Manual override always wins. Selecting a week writes `?week=N`, which is
 *      then authoritative — including for *past* weeks, where the route must
 *      never "walk forward" to the current one.
 *
 *   3. Returning to auto-derive. Selecting the live week **removes** the
 *      parameter rather than pinning it. Pinning would freeze the app on MW13
 *      forever: tomorrow's matchweek would never load, which is exactly the
 *      class of bug the original `useState(11)` caused. Removing the param
 *      hands control back to the server's derivation.
 *
 * Analytics previously kept its week in local `useState` and never touched the
 * URL, so its selected week could not be shared, bookmarked, or survive a
 * refresh — see PR #232.
 */

import { useCallback, useMemo } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { FIRST_WEEK, LAST_WEEK } from "./WeekNav";

export const WEEK_PARAM = "week";

export function useWeekNav() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  /** `?week=` if it is a valid round, otherwise null (= let the server decide). */
  const weekFromUrl = useMemo(() => {
    const raw = params.get(WEEK_PARAM);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= FIRST_WEEK && n <= LAST_WEEK ? n : null;
  }, [params]);

  /**
   * Navigate to a week. `null` clears the parameter and restores auto-derive.
   * Uses `replace` rather than `push`: browsing weeks is refinement of one
   * view, not a stack of pages, so Back should leave the predictor entirely
   * instead of stepping through fifteen matchweeks.
   */
  const goToWeek = useCallback(
    (next: number | null) => {
      const search = new URLSearchParams(Array.from(params.entries()));
      if (next === null) search.delete(WEEK_PARAM);
      else search.set(WEEK_PARAM, String(next));
      const query = search.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [params, pathname, router],
  );

  return { weekFromUrl, goToWeek };
}
