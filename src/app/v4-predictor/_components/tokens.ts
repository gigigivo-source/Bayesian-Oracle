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

export type PickTier = "snipe" | "lock" | "review";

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
 * A review flag always wins: the score at stake is not the point of the card,
 * the decision is. Otherwise the category prefix decides.
 */
export function tierFor(category: string, reviewReason?: string | null): TierDecision {
  const isSnipe = category.startsWith("SNIPE:");
  const isGlobalEv = category === "GLOBAL EV";
  const pts = isSnipe || isGlobalEv ? 20 : 10;
  const label = isGlobalEv ? "Global EV" : category.replace(/^(LOCK|SNIPE):\s*/, "");
  if (reviewReason) return { tier: "review", pts, label };
  return { tier: isSnipe || isGlobalEv ? "snipe" : "lock", pts, label };
}
