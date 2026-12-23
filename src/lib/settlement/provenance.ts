// ĞIGI GIVØ — Per-pick settlement provenance (`settledBy`).
//
// Answers exactly one question per resolved pick: WHICH SOURCE DECIDED IT?
//   · score-derived legs        → the trusted result feed (or "score")
//   · stat-backed legs          → the provider(s) that supplied the deciding
//                                 field(s) via field-level provenance — one
//                                 name when every side agrees, else
//                                 "multi-source"
//   · event-feed legs           → "espn-timeline" (goals/halftime split)
//   · data-unavailability voids → "no-data" (the MISS had no source)
//   · pending picks             → null (never stamped)
//
// The coverage dashboard (/api/coverage) aggregates these labels.

import type { RegistryInput } from "../engine/registry";
import type { CanonicalMatchStats, StatField, StatsFieldSources } from "../data/types";
import type { LegEvaluation } from "./evaluate";

export const PROVENANCE = {
  score: "score",
  timeline: "espn-timeline",
  noData: "no-data",
  multi: "multi-source",
  unknown: "unknown",
} as const;

/**
 * Phase-1 registry input → canonical StatField. Shared with the
 * source-coverage audit so the two contracts cannot drift apart.
 */
export const REGISTRY_STAT_TO_FIELD: Record<string, StatField> = {
  corners: "corners",
  yellowCards: "yellowCards",
  redCards: "redCards",
  shots: "shots",
  shotsOnTarget: "shotsOnTarget",
  fouls: "fouls",
  offsides: "offsides",
  saves: "saves",
  throwIns: "throwIns",
  goalKicks: "goalKicks",
  possession: "possession",
  penalties: "penalties",
  interceptions: "interceptions",
  dribbles: "dribbling",
  aerials: "aerialBattlesWon",
};

export interface SettledByInput {
  /** Registry entry inputs — empty means the leg is score-derived. */
  requiredStats: readonly RegistryInput[];
  /** Evaluation outcome; "pending" returns null (never stamped). */
  outcome: LegEvaluation["outcome"];
  reason?: LegEvaluation["reason"];
  stats: CanonicalMatchStats | null;
  /** stats.metadata.fieldSources — exact per-field provider attribution. */
  fieldSources?: StatsFieldSources | null;
  /** Trusted result feed (MatchResult.resultSource), when known. */
  resultSource?: string | null;
  /** True when the goal sequence came from the event timeline. */
  goalsFromFeed?: boolean;
  /** True when the halftime split came from the event timeline. */
  halftimeFromFeed?: boolean;
  /** Dominant boxscore source — last-resort label for populated stats. */
  fallbackSource?: string | null;
}

/**
 * The `settledBy` label for one resolved pick, or null while pending.
 * Pure: the settlement paths own the plumbing, this owns the semantics.
 */
export function settledByFor(input: SettledByInput): string | null {
  if (input.outcome === "pending") return null;
  if (input.outcome === "void" && input.reason === "no-data") return PROVENANCE.noData;

  // Score-derived legs (1X2, BTTS, Correct Score, clean sheets, …) were
  // decided by the result feed itself.
  if (input.requiredStats.length === 0) {
    return input.resultSource?.trim() || PROVENANCE.score;
  }

  const sources = new Set<string>();
  for (const key of input.requiredStats) {
    if (key === "goalEvents") {
      if (input.goalsFromFeed) sources.add(PROVENANCE.timeline);
      continue;
    }
    if (key === "halfGoals") {
      // Canonical TeamStats never carries a halftime split — only the event
      // timeline produces it.
      if (input.halftimeFromFeed) sources.add(PROVENANCE.timeline);
      continue;
    }
    const field = REGISTRY_STAT_TO_FIELD[key];
    if (!field) continue;
    const home = input.fieldSources?.home[field];
    const away = input.fieldSources?.away[field];
    if (home) sources.add(home);
    if (away) sources.add(away);
  }

  if (sources.size === 0) {
    return (
      input.fallbackSource?.trim() ||
      input.stats?.metadata.sources?.[0] ||
      PROVENANCE.unknown
    );
  }
  if (sources.size === 1) return [...sources][0];
  return PROVENANCE.multi;
}
