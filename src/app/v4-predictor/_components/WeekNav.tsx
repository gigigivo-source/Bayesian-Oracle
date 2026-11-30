"use client";

/**
 * Matchweek timeline control — ‹ Prev | MW13 | Next ›
 *
 * Why buttons rather than a dropdown: reviewers step through adjacent weeks far
 * more often than they jump, and a 38-item `<select>` on a phone is a modal
 * wheel that covers the slate. Prev/Next is one tap, thumb-sized, and its
 * bounds are visible without opening anything. Jumping many weeks is handled by
 * the Analytics rail (desktop) and the "jump to current" affordance here.
 *
 * Kept deliberately dumb: it holds no state and does no navigation. The parent
 * owns the week and the URL, so Commander and Analytics cannot drift apart.
 */

export const FIRST_WEEK = 1;
export const LAST_WEEK = 38;

export function WeekNav({
  week,
  currentWeek,
  onSelect,
  size = "md",
}: {
  /** Week currently shown. Null while the auto-derive request is in flight. */
  week: number | null;
  /** Live derived week, used to offer "jump back to now". */
  currentWeek: number | null;
  onSelect: (week: number) => void;
  size?: "md" | "sm";
}) {
  const atStart = week !== null && week <= FIRST_WEEK;
  const atEnd = week !== null && week >= LAST_WEEK;
  const isCurrent = week !== null && currentWeek !== null && week === currentWeek;

  const step = size === "sm" ? "h-8 w-8 text-[14px]" : "h-10 w-10 text-[17px]";
  const label = size === "sm" ? "text-[15px]" : "text-[19px]";

  const btn =
    "grid place-items-center rounded-lg border border-white/[0.09] bg-white/[0.04] " +
    "font-bold text-slate-300 transition-colors active:bg-white/[0.10] " +
    "disabled:cursor-not-allowed disabled:opacity-30 disabled:active:bg-white/[0.04]";

  return (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        aria-label={`Previous matchweek${week ? ` (Matchweek ${week - 1})` : ""}`}
        disabled={week === null || atStart}
        onClick={() => week !== null && onSelect(week - 1)}
        className={`${btn} ${step}`}
      >
        ‹
      </button>

      <div className="min-w-[104px] text-center">
        <p
          className={`${label} font-black leading-none tabular-nums text-white`}
          aria-live="polite"
        >
          {week === null ? "—" : `MW${week}`}
        </p>
      </div>

      <button
        type="button"
        aria-label={`Next matchweek${week ? ` (Matchweek ${week + 1})` : ""}`}
        disabled={week === null || atEnd}
        onClick={() => week !== null && onSelect(week + 1)}
        className={`${btn} ${step}`}
      >
        ›
      </button>

      {/* Only offered when the user has navigated away from the live week —
          the whole point of the auto-derive default is that it needs no
          prompting, so an always-visible "today" button would be noise. */}
      {!isCurrent && currentWeek !== null && (
        <button
          type="button"
          onClick={() => onSelect(currentWeek)}
          className="ml-1 rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-1.5 text-[11px] font-bold text-amber-200 transition-colors active:bg-amber-400/20"
        >
          Now
        </button>
      )}
    </div>
  );
}
