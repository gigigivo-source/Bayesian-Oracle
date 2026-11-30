"use client";

/**
 * Matchweek selector — the direct MW1–MW38 dropdown.
 *
 * A native `<select>` rather than a custom popup: on a phone it opens the OS
 * wheel, which is thumb-sized, scrollable, accessible, and free. A custom list
 * of 38 rows would have to reimplement all of that and would still be slower to
 * operate one-handed.
 *
 * Prev/Next was removed in favour of this. The two were doing the same job and
 * the dropdown does it better: it jumps directly to any round, which is the
 * actual task when reviewing history, and it shows where you are in the season
 * without tapping anything.
 *
 * The control is presentational — the parent owns the week and the URL — so the
 * Commander and Analytics views cannot drift apart.
 */

export const FIRST_WEEK = 1;
export const LAST_WEEK = 38;

export const MATCHWEEKS = Array.from(
  { length: LAST_WEEK - FIRST_WEEK + 1 },
  (_, i) => FIRST_WEEK + i,
);

export function WeekNav({
  week,
  currentWeek,
  onSelect,
  size = "md",
}: {
  /** Week currently shown. Null while the auto-derive request is in flight. */
  week: number | null;
  /** Live derived week, used to label the current round and offer "jump to now". */
  currentWeek: number | null;
  onSelect: (week: number) => void;
  size?: "md" | "sm";
}) {
  const isCurrent = week !== null && currentWeek !== null && week === currentWeek;
  const padding = size === "sm" ? "px-2 py-1.5 text-[12px]" : "px-3 py-2 text-[14px]";

  return (
    <div className="flex items-center gap-2">
      <label className="inline-flex items-center gap-1.5">
        <span className="sr-only">Select matchweek</span>
        <select
          aria-label="Select matchweek"
          value={week ?? ""}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (Number.isInteger(next) && next >= FIRST_WEEK && next <= LAST_WEEK) {
              onSelect(next);
            }
          }}
          className={`appearance-none rounded-lg border border-white/[0.14] bg-[#05070d] font-bold text-white outline-none transition-colors focus:border-amber-400/60 focus:ring-1 focus:ring-amber-400/40 ${padding}`}
        >
          {/* Placeholder while the server resolves the live week. */}
          {week === null && <option value="">—</option>}
          {MATCHWEEKS.map((w) => (
            <option key={w} value={w}>
              Matchweek {w}
              {w === currentWeek ? " (current)" : ""}
            </option>
          ))}
        </select>
        <span aria-hidden className="pointer-events-none -ml-6 text-[10px] text-slate-400">
          ▾
        </span>
      </label>

      {/* Only offered when the user has navigated away from the live week: on
          the default view it would be a button that does nothing. */}
      {!isCurrent && currentWeek !== null && (
        <button
          type="button"
          onClick={() => onSelect(currentWeek)}
          className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-1.5 text-[11px] font-bold text-amber-200 transition-colors active:bg-amber-400/20"
        >
          Now
        </button>
      )}
    </div>
  );
}
