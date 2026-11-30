/**
 * Manual-review flags — data, not logic.
 *
 * Each entry states a fact the frozen tier lists cannot see: a side whose real
 * league position contradicts how the engine treats it. Kept as data so that
 *   · the engine stays untouched and bit-identical,
 *   · the UI can never invent a flag, and
 *   · a stale flag is *deleted*, not "fixed" in code.
 *
 * Keys are matchweek → `${home}|${away}` → reason. Rules for adding one:
 *   1. It must be verifiable against the live table, and the reason must say
 *      what was verified and when.
 *   2. It is not a prediction. It is a question for the user.
 *   3. It expires with its matchweek. An empty object is the normal state.
 */

export const REVIEW_FLAGS: Record<number, Record<string, string>> = {
  13: {
    "Chelsea|Crystal Palace":
      "Palace are 20th (7 pts, L-L-L-L-L). Engine backs Chelsea — 11th, lost 3 of their last 5.",
    "Coventry|Ipswich":
      "Both are bottom-5 on 12 pts, yet the engine treats this as a routine home win.",
  },
};
