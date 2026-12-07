import type {
  CanonicalFixtureFieldStates,
  CanonicalMetricObservationFor,
} from "@/lib/data/oracleContract";

const fixtureIdentity = {
  canonical_competition_id: "competition:eng-1",
  canonical_event_id: "event:eng-1:arsenal-chelsea-2026-08-21",
  canonical_home_team_id: "team:eng-1:arsenal",
  canonical_away_team_id: "team:eng-1:chelsea",
};

const observedXg: CanonicalMetricObservationFor<"team_xG"> = {
  metric: "team_xG",
  value: 1.45,
  unit: "goals",
  measurement_basis: "historical_average",
  subject: {
    entity_type: "team",
    canonical_team_id: fixtureIdentity.canonical_home_team_id,
    canonical_competition_id: fixtureIdentity.canonical_competition_id,
    canonical_event_id: fixtureIdentity.canonical_event_id,
    home_away_orientation: "home",
  },
  provenance: {
    source_name: "Oracle Academy",
    timestamp: "2026-08-21T18:55:00.000Z",
    as_of_date: "2026-08-20",
    measurement_basis: "historical_average",
    sample_size: 3,
    fetch_method: "local_dataset",
  },
};

const conflictingXga: [
  CanonicalMetricObservationFor<"team_xGA">,
  CanonicalMetricObservationFor<"team_xGA">,
] = [
  {
    metric: "team_xGA",
    value: 1.45,
    unit: "goals",
    measurement_basis: "rolling_average",
    subject: {
      entity_type: "team",
      canonical_team_id: fixtureIdentity.canonical_home_team_id,
      canonical_competition_id: fixtureIdentity.canonical_competition_id,
      canonical_event_id: fixtureIdentity.canonical_event_id,
      home_away_orientation: "home",
    },
    provenance: {
      source_name: "API-Football",
      timestamp: "2026-08-21T18:58:00.000Z",
      as_of_date: "2026-08-20",
      measurement_basis: "rolling_average",
      sample_size: 5,
    },
  },
  {
    metric: "team_xGA",
    value: 1.6,
    unit: "goals",
    measurement_basis: "rolling_average",
    subject: {
      entity_type: "team",
      canonical_team_id: fixtureIdentity.canonical_home_team_id,
      canonical_competition_id: fixtureIdentity.canonical_competition_id,
      canonical_event_id: fixtureIdentity.canonical_event_id,
      home_away_orientation: "home",
    },
    provenance: {
      source_name: "Understat",
      timestamp: "2026-08-21T18:58:04.000Z",
      as_of_date: "2026-08-20",
      measurement_basis: "rolling_average",
      sample_size: 6,
    },
  },
];

/** Shared UI-only fixture; no provider or database access is performed. */
export const MOCK_ORACLE_FIELD_LIFECYCLE: CanonicalFixtureFieldStates = {
  team_xG: {
    status: "observed",
    metric: "team_xG",
    observations: [observedXg],
    failures: [],
    pending_source_names: [],
  },
  team_xGA: {
    status: "conflicting",
    metric: "team_xGA",
    observations: conflictingXga,
    failures: [],
    conflict_reason: "different_value_or_point_in_time",
    pending_source_names: [],
  },
  goals_scored: {
    status: "deferred",
    metric: "goals_scored",
    reason: "global-deadline-expired",
    pending_source_names: ["StatsBomb"],
    failures: [{
      source_name: "Understat",
      reason: "timeout",
      timeout_scope: "global",
    }],
  },
  raw_corner_count: {
    status: "exhausted",
    metric: "raw_corner_count",
    n_a_reason: "all-eligible-sources-exhausted",
    failures: [
      { source_name: "API-Football", reason: "provider-no-data" },
      { source_name: "StatsBomb", reason: "provider-no-data" },
    ],
  },
};
