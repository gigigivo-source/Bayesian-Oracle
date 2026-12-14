/**
 * Trust state for a match's actual score in the mutable performance projection.
 * Historical rows default to `unverified`; only a trusted result provider may
 * promote a score to `verified`.
 */
export const ACTUAL_RESULT_STATUSES = ["pending", "verified", "unavailable", "unverified"] as const;
export type ActualResultStatus = (typeof ACTUAL_RESULT_STATUSES)[number];

export interface ActualScoreRecord {
  actualResultStatus?: unknown;
  homeScore?: unknown;
  awayScore?: unknown;
}

export interface VerifiedActualScore {
  homeScore: number;
  awayScore: number;
}

/** Parse provider score fields without coercing blanks or malformed values to zero. */
export function parseNonNegativeIntegerScore(value: unknown): number | null {
  let score: number;
  if (typeof value === "number") {
    score = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+(?:\.0+)?$/.test(trimmed)) return null;
    score = Number(trimmed);
  } else {
    return null;
  }
  return Number.isSafeInteger(score) && score >= 0 ? score : null;
}

/** Missing, pending, legacy, or manually supplied scores are never usable. */
export function verifiedActualScore(record: ActualScoreRecord): VerifiedActualScore | null {
  if (record.actualResultStatus !== "verified") return null;
  const homeScore = parseNonNegativeIntegerScore(record.homeScore);
  const awayScore = parseNonNegativeIntegerScore(record.awayScore);
  if (homeScore === null || awayScore === null) return null;
  return { homeScore, awayScore };
}

/** Human-readable label used instead of rendering an untrusted numeric score. */
export function actualResultLabel(record: ActualScoreRecord): string {
  const score = verifiedActualScore(record);
  if (score) return `${score.homeScore}-${score.awayScore}`;
  if (record.actualResultStatus === "unavailable") return "Result unavailable";
  if (record.actualResultStatus === "unverified" || record.actualResultStatus === "verified") {
    return "Score unverified";
  }
  return "Result pending";
}
