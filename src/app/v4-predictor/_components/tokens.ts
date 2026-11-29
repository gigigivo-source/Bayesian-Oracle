// ─────────────────────────────────────────────────────────────────────────────
// Competition slate — visual tokens.
//
// Deliberately separate from `_components/design.ts` (the app-wide shell).
// These tokens encode *scoring significance*, not branding:
//
//   SNIPE  20 pts — gold/amber. The only outcome that pays double. Must be the
//                   first thing the eye lands on, before category or team names.
//   LOCK   10 pts — cool slate/cyan. Confident, quiet, scannable in a column.
//   REVIEW  ⚠     — amber-red warning. Rarer than everything else by design:
//                   if this badge ever shows up on 4+ cards it has stopped
//                   meaning anything, and the slate should be re-checked.
//
// Colour is never the *only* channel — every state also carries a text label,
// so the palette survives a greyscale phone screen in bright sunlight.
// ─────────────────────────────────────────────────────────────────────────────

export type PickTier = "snipe" | "lock" | "review";

export const TIER_STYLES: Record<
  PickTier,
  {
    card: string;
    rail: string;
    badge: string;
    label: string;
    score: string;
    accentText: string;
  }
> = {
  snipe: {
    // Gold rail reads as "this one pays 20" from across a room.
    card: "border-amber-400/45 bg-gradient-to-br from-amber-400/[0.09] via-white/[0.03] to-transparent shadow-[0_0_0_1px_rgba(251,191,36,0.08),0_8px_28px_-12px_rgba(251,191,36,0.45)]",
    rail: "bg-gradient-to-b from-amber-300 to-orange-500",
    badge: "bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950 shadow-sm shadow-amber-500/40",
    label: "SNIPE",
    score: "text-amber-300",
    accentText: "text-amber-200/90",
  },
  lock: {
    card: "border-white/[0.09] bg-white/[0.03] hover:border-white/[0.16]",
    rail: "bg-gradient-to-b from-cyan-400/70 to-blue-500/50",
    badge: "bg-cyan-500/15 text-cyan-200 ring-1 ring-inset ring-cyan-400/30",
    label: "LOCK",
    score: "text-slate-100",
    accentText: "text-slate-400",
  },
  review: {
    // Amber-red, not pure red: it is a question, not an error.
    card: "border-orange-400/45 bg-gradient-to-br from-orange-500/[0.10] via-white/[0.03] to-transparent",
    rail: "bg-gradient-to-b from-orange-400 to-red-500",
    badge: "bg-orange-500/15 text-orange-200 ring-1 ring-inset ring-orange-400/40",
    label: "REVIEW",
    score: "text-white",
    accentText: "text-orange-200/80",
  },
} as const;

/** 20 for a Snipe, 10 for a Lock — the score actually at stake. */
export function targetFor(category: string): { pts: number; isSnipe: boolean } {
  const isSnipe = category.startsWith("SNIPE:");
  return { pts: isSnipe ? 20 : 10, isSnipe };
}
