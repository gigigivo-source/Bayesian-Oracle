/**
 * Design tokens for both competition views.
 *
 * Colour encodes *score*, not decoration:
 *   SNIPE / GLOBAL EV  20-point exact-score target — gold.
 *   LOCK   10-point target — cyan. Confident, quiet, scannable in a column.
 *   REVIEW       — orange-red. A question for the human, not an error.
 *
 * Every state also carries a text label, so the hierarchy survives greyscale,
 * sunlight, and colour-blindness. Colour is never the only channel.
 */

export type PickTier = "snipe" | "lock" | "review" | "insufficient";

export interface TierStyle {
  /** Card surface + border. */
  card: string;
  /** 3–4px edge rail. */
  rail: string;
  /** Small uppercase badge. */
  badge: string;
  /** Large scoreline. */
  score: string;
  /** Secondary text (category line). */
  sub: string;
}

export const TIER: Record<PickTier, TierStyle> = {
  snipe: {
    card: "border-amber-400/45 bg-gradient-to-br from-amber-400/[0.10] via-white/[0.03] to-transparent shadow-[0_10px_30px_-14px_rgba(251,191,36,0.50)]",
    rail: "bg-gradient-to-b from-amber-300 to-orange-500",
    badge: "bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950",
    score: "text-amber-300",
    sub: "text-amber-200/80",
  },
  lock: {
    card: "border-white/[0.09] bg-white/[0.03]",
    rail: "bg-gradient-to-b from-cyan-400/70 to-blue-500/50",
    badge: "bg-cyan-500/15 text-cyan-200 ring-1 ring-inset ring-cyan-400/30",
    score: "text-slate-100",
    sub: "text-slate-400",
  },
  review: {
    card: "border-orange-400/45 bg-gradient-to-br from-orange-500/[0.10] via-white/[0.03] to-transparent",
    rail: "bg-gradient-to-b from-orange-400 to-red-500",
    badge: "bg-orange-500/20 text-orange-200 ring-1 ring-inset ring-orange-400/40",
    score: "text-white",
    sub: "text-orange-200/80",
  },
  insufficient: {
    card: "border-white/[0.10] bg-white/[0.02]",
    rail: "bg-slate-600",
    badge: "bg-slate-700/50 text-slate-300 ring-1 ring-inset ring-white/10",
    score: "text-slate-500",
    sub: "text-slate-500",
  },
};

/** Page background shared by both paradigms. */
export const PAGE_BG = "bg-[#0A0C10]";

export interface TierDecision {
  tier: PickTier;
  /** Points at stake. */
  pts: number;
  /** Category with the "LOCK:/SNIPE:" prefix stripped, for display. */
  label: string;
}

/**
 * Derive the display tier for a prediction.
 *
 * Backend status is authoritative for failure and ready states. Otherwise a
 * review flag wins: the score at stake is not the point of the card, the
 * decision is. Finally, the category prefix decides.
 */
export function tierFor(
  category: string,
  reviewReason?: string | null,
  status?: "ready" | "data_insufficient" | "unavailable",
): TierDecision {
  // The route's row status is the prediction decision. Some response wrappers
  // can retain a failure category alongside a ready prediction; optional form
  // or market evidence must not turn that ready prediction back into a failure.
  if (status === "data_insufficient") {
    return { tier: "insufficient", pts: 0, label: "Data insufficient" };
  }
  if (status === "unavailable") {
    return { tier: "insufficient", pts: 0, label: "Unavailable" };
  }
  if (status === "ready") {
    if (category === "V8: DATA INSUFFICIENT") {
      category = "V8: NO-CHEAT ENSEMBLE";
    } else if (
      category === "SUPERSPORT: DATA INSUFFICIENT" ||
      category === "SUPERSPORT: UNAVAILABLE"
    ) {
      category = "SUPERSPORT: CAUSAL CSV EP";
    }
  }

  const isSnipe = category.startsWith("SNIPE:");
  const isGlobalEv = category === "GLOBAL EV";
  const isGlobalEp = category.startsWith("GLOBAL EP:");
  const isV5Exact = category === "V5: XG SAFETY NET";
  const isV5SafetyNet = category === "V5: SAFETY NET";
  const isV6Hybrid = category === "V6: HYBRID MARKET";
  const isV8Ensemble = category === "V8: NO-CHEAT ENSEMBLE";
  const isSuperSportEp = category === "SUPERSPORT: CAUSAL CSV EP";
  const isInsufficient = category === "V8: DATA INSUFFICIENT" ||
    category === "SUPERSPORT: DATA INSUFFICIENT";
  const isUnavailable = category === "SUPERSPORT: UNAVAILABLE";
  const isLock = category.startsWith("LOCK:") && category !== "LOCK: Unknown";
  const isExactTarget = isSnipe || isGlobalEv || isGlobalEp || isV5Exact ||
    isV6Hybrid || isV8Ensemble || isSuperSportEp;
  const isKnown = isSnipe || isGlobalEv || isGlobalEp || isV5Exact || isV5SafetyNet ||
    isV6Hybrid || isV8Ensemble || isSuperSportEp || isLock || isInsufficient || isUnavailable;
  const pts = isInsufficient || isUnavailable || !isKnown ? 0 : isExactTarget ? 20 : 10;
  const label = isInsufficient
    ? "Data insufficient"
    : isUnavailable
      ? "Unavailable"
      : isGlobalEv
        ? "Global EV"
        : isGlobalEp
          ? "Global EP"
          : isV5Exact
            ? "XG grid"
            : isV5SafetyNet
              ? "Safety Net"
              : isV6Hybrid
                ? "Hybrid Market"
                : isV8Ensemble
                  ? "V8 Ensemble"
                  : isSuperSportEp
                    ? "SuperSport causal CSV EP"
                    : category.replace(/^(LOCK|SNIPE|V5):\s*/, "");
  if (isInsufficient || isUnavailable) return { tier: "insufficient", pts, label };
  // An unrecognized category is not silently promoted to a 10-point lock.
  if (!isKnown) return { tier: "review", pts: 0, label };
  if (reviewReason) return { tier: "review", pts, label };
  return { tier: isExactTarget ? "snipe" : "lock", pts, label };
}
