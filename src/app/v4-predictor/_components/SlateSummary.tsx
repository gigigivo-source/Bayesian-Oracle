"use client";

/**
 * The one-line answer to "is this ready?".
 *
 * Counts, not prose. The user should be able to decide to submit without
 * reading a single card, then drop into the cards only if REVIEW is non-zero.
 */

export function SlateSummary({
  total,
  snipes,
  locks,
  reviews,
  overrides,
  maxPoints,
  atRisk,
  onJumpToReview,
}: {
  total: number;
  snipes: number;
  locks: number;
  reviews: number;
  overrides: number;
  maxPoints: number;
  /** Points currently staked on REVIEW cards — the exposure being accepted. */
  atRisk: number;
  onJumpToReview?: () => void;
}) {
  const ready = reviews === 0 || overrides > 0;

  return (
    <div className="mb-4 rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-baseline gap-1.5">
          <span className="font-mono text-[26px] font-black leading-none tabular-nums text-white">
            {total}
          </span>
          <span className="text-[11px] font-semibold text-slate-500">
            fixtures · max {maxPoints}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
          <span className="rounded-md bg-gradient-to-r from-amber-400 to-orange-500 px-1.5 py-1 text-slate-950">
            {snipes} snipe
          </span>
          <span className="rounded-md bg-cyan-500/15 px-1.5 py-1 text-cyan-200 ring-1 ring-inset ring-cyan-400/30">
            {locks} lock
          </span>
          {reviews > 0 && (
            <button
              type="button"
              onClick={onJumpToReview}
              className="rounded-md bg-orange-500/15 px-1.5 py-1 text-orange-200 ring-1 ring-inset ring-orange-400/30 transition-colors hover:bg-orange-500/25"
            >
              {reviews} review
            </button>
          )}
        </div>
      </div>

      {(reviews > 0 || overrides > 0) && (
        <p
          className={`mt-2.5 border-t border-white/[0.07] pt-2 text-[11px] leading-snug ${
            ready ? "text-slate-400" : "text-orange-200"
          }`}
        >
          {overrides > 0 && (
            <>
              <strong className="font-bold text-white">{overrides}</strong> manual
              override{overrides === 1 ? "" : "s"} applied.{" "}
            </>
          )}
          {reviews > 0 && overrides === 0 && (
            <>
              <strong className="font-bold text-white">{atRisk} pts</strong> staked
              on {reviews} fixture{reviews === 1 ? "" : "s"} the engine flagged for
              review. Submit as-is, or change them.
            </>
          )}
        </p>
      )}
    </div>
  );
}
