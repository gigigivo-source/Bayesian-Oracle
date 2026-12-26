import { describe, expect, it } from "vitest";
import type { CanonicalMetricObservation } from "../data/oracleContract";
import { archivedPreMatchXg, type ArchivedV5Fixture } from "./v5Archive";

function observation(
  side: "home" | "away",
  value: number,
  timestamp = "2020-01-01T12:00:00.000Z",
): CanonicalMetricObservation {
  return {
    metric: "team_xG",
    value,
    unit: "goals",
    measurement_basis: "rolling_average",
    subject: {
      entity_type: "team",
      canonical_team_id: `team:${side}`,
      canonical_competition_id: "competition:eng-1",
      canonical_event_id: "event:test",
      home_away_orientation: side,
    },
    provenance: {
      source_name: "Understat",
      timestamp,
      as_of_date: timestamp.slice(0, 10),
      measurement_basis: "rolling_average",
      sample_size: 5,
      fetch_method: "python_scraper",
    },
  };
}

function fixture(observations: CanonicalMetricObservation[]): ArchivedV5Fixture {
  return {
    id: "fixture",
    kickoff_at: "2020-01-02T15:00:00.000Z",
    prediction_at: "2020-01-02T14:30:00.000Z",
    home_team: "Home",
    away_team: "Away",
    pre_match_observations: observations,
  };
}

describe("archived V5 xG eligibility", () => {
  it("accepts strictly prior rolling Understat observations", () => {
    expect(archivedPreMatchXg(fixture([
      observation("home", 1.25),
      observation("away", 0.75),
    ]))).toEqual([1.25, 0.75]);
  });

  it("rejects a current-match or future observation", () => {
    const current = fixture([
      observation("home", 1.25, "2020-01-02T14:30:00.000Z"),
      observation("away", 0.75),
    ]);
    expect(archivedPreMatchXg(current)).toBeNull();
  });

  it("rejects an observation belonging to another canonical fixture", () => {
    const identity = {
      canonical_competition_id: "competition:eng-1",
      canonical_event_id: "event:another-fixture",
      canonical_home_team_id: "team:home",
      canonical_away_team_id: "team:away",
    };
    expect(archivedPreMatchXg(fixture([
      observation("home", 1.25),
      observation("away", 0.75),
    ]), undefined, identity)).toBeNull();
  });

  it("does not substitute a goal average or an unattributed proxy", () => {
    const wrongSource = observation("home", 1.25);
    wrongSource.provenance.source_name = "goals-derived";
    expect(archivedPreMatchXg(fixture([
      wrongSource,
      observation("away", 0.75),
    ]))).toBeNull();

    const wrongBasis = observation("home", 1.25);
    wrongBasis.measurement_basis = "historical_average";
    wrongBasis.provenance.measurement_basis = "historical_average";
    expect(archivedPreMatchXg(fixture([
      wrongBasis,
      observation("away", 0.75),
    ]))).toBeNull();
  });
});
