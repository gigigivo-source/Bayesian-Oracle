// Validation for archived pre-match xG observations used by the V5 replay.
//
// Phase 10 stores rolling Understat team_xG observations, not a live engine
// snapshot. This helper deliberately preserves that distinction: it validates
// point-in-time eligibility but does not relabel the values as canonical live
// engine xG.

import {
  isSubjectForFixture,
  type CanonicalFixtureIdentity,
  type CanonicalMetricObservation,
} from "../data/oracleContract";
import type { XgPair } from "../v4-predictor";

export interface ArchivedV5Fixture {
  id: string;
  kickoff_at: string;
  prediction_at: string;
  home_team: string;
  away_team: string;
  pre_match_observations?: CanonicalMetricObservation[];
}

function finiteXg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Extract the two Understat rolling-xG values available at `cutoff`.
 *
 * A row is rejected unless it is a goals-valued rolling average, has a valid
 * sample size of at least three, and its provenance timestamp is strictly
 * before both the prediction cutoff and kickoff. Missing/duplicate/invalid
 * sides return null rather than borrowing the other side or a goal average.
 * When a canonical identity is supplied, the observation must belong to that
 * exact fixture and team as well.
 */
export function archivedPreMatchXg(
  fixture: ArchivedV5Fixture,
  cutoff: string = fixture.prediction_at,
  identity?: CanonicalFixtureIdentity,
  onIssue?: (issue: string) => void,
): XgPair | null {
  const reject = (issue: string): null => {
    onIssue?.(issue);
    return null;
  };
  const cutoffMs = Date.parse(cutoff);
  const kickoffMs = Date.parse(fixture.kickoff_at);
  if (!Number.isFinite(cutoffMs) || !Number.isFinite(kickoffMs) || cutoffMs >= kickoffMs) {
    return reject("invalid_fixture_cutoff");
  }
  const observations = fixture.pre_match_observations ?? [];
  const read = (side: "home" | "away"): number | null => {
    const candidates = observations.filter((observation) => {
      const provenance = observation.provenance;
      return observation.metric === "team_xG" &&
        observation.unit === "goals" &&
        observation.measurement_basis === "rolling_average" &&
        observation.subject.home_away_orientation === side &&
        (!identity || isSubjectForFixture(observation.subject, identity)) &&
        provenance?.source_name === "Understat" &&
        provenance.measurement_basis === "rolling_average" &&
        typeof provenance.sample_size === "number" && provenance.sample_size >= 3 &&
        validTimestamp(provenance.timestamp) &&
        Date.parse(provenance.timestamp) < cutoffMs &&
        Date.parse(provenance.timestamp) < kickoffMs &&
        finiteXg(observation.value);
    });
    if (candidates.length !== 1) {
      onIssue?.(candidates.length === 0 ? `no_valid_${side}_team_xG` : `ambiguous_${side}_team_xG`);
      return null;
    }
    return candidates[0]?.value ?? null;
  };
  const home = read("home");
  const away = read("away");
  return home === null || away === null ? null : [home, away];
}
