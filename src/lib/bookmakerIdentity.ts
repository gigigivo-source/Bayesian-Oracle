/**
 * Shared executable-bookmaker identity guard.
 *
 * A feed name, an aggregate/model price, or a closing/consensus label is not a
 * bookmaker quote. Callers must retain the named book returned by an actual
 * bookmaker feed rather than wrapping or relabelling it.
 */
const NON_BOOKMAKER_LABELS = new Set([
  "",
  "unknown",
  "n/a",
  "na",
  "none",
  "null",
  "consensus",
  "average",
  "max",
  "maximum",
  "min",
  "minimum",
  "market",
  "aggregate",
  "espn",
  "espn pickcenter",
  "espn pick center",
  "bzzoiro",
  "bzzoiro consensus",
  "the odds api",
  "fair odds",
  "fair market model",
  "fair market",
  "model derived",
  "model-derived",
]);

export function normalizeBookmakerLabel(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** True only for a plausible named bookmaker, never a feed/aggregate label. */
export function isExecutableBookmakerName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const label = normalizeBookmakerLabel(value);
  if (!label || NON_BOOKMAKER_LABELS.has(label)) return false;
  // Reject feed wrappers such as "The Odds API · Bet365" and provider-specific
  // consensus/pickcenter labels instead of treating the wrapper as a book.
  // Compare a compact form too, so punctuation/casing cannot bypass the guard.
  const compact = label.replace(/[^a-z0-9]+/g, "");
  if (compact.startsWith("espn") || compact.startsWith("bzzoiro") ||
      compact.startsWith("theoddsapi")) return false;
  return !/(?:consensus|pickcenter|aggregate|model[-_ ]?derived|fair[-_ ]?odds|fair[-_ ]?market)/i.test(label);
}
