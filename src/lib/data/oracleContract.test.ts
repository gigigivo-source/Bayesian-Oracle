import { describe, expect, it } from "vitest";
import {
  SOURCE_FAILURE_REASONS,
  isSubjectForFixture,
  mapFailureReasonToLifecycleStatus,
  parseCanonicalMetricObservation,
  resolveFieldLifecycle,
  type CanonicalFixtureContract,
  type CanonicalFixtureIdentity,
  type CanonicalMetricObservationFor,
  type SourceAttempt,
  type SourceFailureReason,
} from "./oracleContract";

const TEAM_XG_PAYLOAD = {
  metric: "team_xG",
  value: 1.72,
  unit: "goals",
  measurement_basis: "match_observation",
  subject: {
    entity_type: "team",
    canonical_team_id: "team-home",
    canonical_competition_id: "league-1",
    canonical_event_id: "event-1",
    home_away_orientation: "home",
  },
  provenance: {
    source_name: "MockProvider",
    timestamp: "2026-08-21T09:00:00Z",
    as_of_date: "2026-08-21",
    measurement_basis: "match_observation",
    sample_size: 1,
  },
} satisfies Record<string, unknown>;

const FIXTURE: CanonicalFixtureIdentity = {
  canonical_competition_id: "league-1",
  canonical_event_id: "event-1",
  canonical_home_team_id: "team-home",
  canonical_away_team_id: "team-away",
};

function parseTeamXG(
  payload: Record<string, unknown> = TEAM_XG_PAYLOAD,
): CanonicalMetricObservationFor<"team_xG"> {
  const result = parseCanonicalMetricObservation(payload, "team_xG");
  if (!result.success) throw new Error(JSON.stringify(result.issues));
  return result.data;
}

function cloneTeamXG(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(TEAM_XG_PAYLOAD)) as Record<string, unknown>;
}

function failureAttempt(
  sourceName: string,
  reason: SourceFailureReason,
): SourceAttempt<"team_xG"> {
  if (reason === "credential-unavailable") {
    return { source_name: sourceName, outcome: "ineligible", reason };
  }
  if (reason === "timeout") {
    return { source_name: sourceName, outcome: "failed", reason, timeout_scope: "source" };
  }
  return { source_name: sourceName, outcome: "failed", reason };
}

describe("canonical metric contract", () => {
  it("accepts a team xG observation with complete provenance and canonical identity", () => {
    const parsed = parseCanonicalMetricObservation(TEAM_XG_PAYLOAD, "team_xG");

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({
      metric: "team_xG",
      unit: "goals",
      subject: {
        entity_type: "team",
        canonical_team_id: "team-home",
        canonical_competition_id: "league-1",
        canonical_event_id: "event-1",
        home_away_orientation: "home",
      },
      provenance: {
        source_name: "MockProvider",
        timestamp: "2026-08-21T09:00:00Z",
        as_of_date: "2026-08-21",
        measurement_basis: "match_observation",
        sample_size: 1,
      },
    });
  });

  it.each([
    ["goals_scored", "team_xG"],
    ["goals_conceded", "team_xGA"],
    ["raw_corner_count", "corner_average_per_game"],
    ["corner_average_per_game", "raw_corner_count"],
  ] as const)("rejects %s when the requested field is %s", (actualMetric, expectedMetric) => {
    const payload = { ...cloneTeamXG(), metric: actualMetric };
    const parsed = parseCanonicalMetricObservation(payload, expectedMetric);

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.issues.some((issue) => issue.code === "unexpected-metric")).toBe(true);
  });

  it("does not accept ambiguous xG aliases in place of the canonical team/player keys", () => {
    const parsed = parseCanonicalMetricObservation({ ...cloneTeamXG(), metric: "xG" });

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.issues.some((issue) => issue.code === "invalid-metric")).toBe(true);
  });

  it("keeps team_xG and player_xG as different subject scopes", () => {
    const playerPayload = {
      ...cloneTeamXG(),
      metric: "player_xG",
      subject: {
        entity_type: "player",
        canonical_player_id: "player-9",
        canonical_team_id: "team-home",
        canonical_competition_id: "league-1",
        canonical_event_id: "event-1",
        home_away_orientation: "home",
      },
    };
    const playerResult = parseCanonicalMetricObservation(playerPayload, "player_xG");
    const playerSubjectUnderTeamMetric = { ...playerPayload, metric: "team_xG" };
    const teamResultWithPlayerSubject = parseCanonicalMetricObservation(
      playerSubjectUnderTeamMetric,
      "team_xG",
    );

    expect(playerResult.success).toBe(true);
    expect(teamResultWithPlayerSubject.success).toBe(false);
    if (teamResultWithPlayerSubject.success) return;
    expect(teamResultWithPlayerSubject.issues.some((issue) =>
      issue.code === "subject-metric-mismatch",
    )).toBe(true);

    const teamPayloadWithPlayerMetric = {
      ...cloneTeamXG(),
      metric: "player_xG",
    };
    const wrongEntityResult = parseCanonicalMetricObservation(
      teamPayloadWithPlayerMetric,
      "player_xG",
    );
    expect(wrongEntityResult.success).toBe(false);
  });

  it("separates raw corner observations from per-game averages by unit and basis", () => {
    const average = {
      ...cloneTeamXG(),
      metric: "corner_average_per_game",
      value: 5.4,
      unit: "corners_per_game",
      measurement_basis: "season_average",
      provenance: {
        ...(TEAM_XG_PAYLOAD.provenance as Record<string, unknown>),
        as_of_date: "2026-08-20",
        measurement_basis: "season_average",
        sample_size: 20,
      },
    };
    const acceptedAverage = parseCanonicalMetricObservation(
      average,
      "corner_average_per_game",
    );
    expect(acceptedAverage.success).toBe(true);
    const rollingAverage = {
      ...average,
      measurement_basis: "rolling_average",
      provenance: {
        ...(average.provenance as Record<string, unknown>),
        measurement_basis: "rolling_average",
      },
    };
    expect(parseCanonicalMetricObservation(
      rollingAverage,
      "corner_average_per_game",
    ).success).toBe(true);
    const academyAverage = {
      ...average,
      measurement_basis: "historical_average",
      provenance: {
        ...(average.provenance as Record<string, unknown>),
        measurement_basis: "historical_average",
        sample_size: 3,
        fetch_method: "local_dataset",
      },
    };
    expect(parseCanonicalMetricObservation(
      academyAverage,
      "corner_average_per_game",
    ).success).toBe(true);

    const invalidAverageBasis = {
      ...average,
      measurement_basis: "match_observation",
      provenance: {
        ...(average.provenance as Record<string, unknown>),
        measurement_basis: "match_observation",
      },
    };
    const rejectedAverage = parseCanonicalMetricObservation(
      invalidAverageBasis,
      "corner_average_per_game",
    );
    expect(rejectedAverage.success).toBe(false);
    if (rejectedAverage.success) return;
    expect(rejectedAverage.issues.some((issue) => issue.code === "basis-metric-mismatch")).toBe(true);

    const rawCount: Record<string, unknown> = {
      ...cloneTeamXG(),
      metric: "raw_corner_count",
      value: 8,
      unit: "corners",
    };
    const acceptedRawCount = parseCanonicalMetricObservation(rawCount, "raw_corner_count");
    expect(acceptedRawCount.success).toBe(true);

    const invalidRawBasis = {
      ...rawCount,
      measurement_basis: "rolling_average",
      provenance: {
        ...(rawCount.provenance as Record<string, unknown>),
        measurement_basis: "rolling_average",
      },
    };
    expect(parseCanonicalMetricObservation(invalidRawBasis, "raw_corner_count").success).toBe(false);
  });

  it("accepts the explicit Python scraper method and rejects other provenance methods", () => {
    const python = {
      ...cloneTeamXG(),
      provenance: {
        ...(TEAM_XG_PAYLOAD.provenance as Record<string, unknown>),
        fetch_method: "python_scraper",
      },
    };
    const parsedPython = parseCanonicalMetricObservation(python, "team_xG");
    expect(parsedPython.success).toBe(true);
    if (parsedPython.success) {
      expect(parsedPython.data.provenance.fetch_method).toBe("python_scraper");
    }

    const unsupportedMethod = {
      ...python,
      provenance: { ...python.provenance, fetch_method: "browser" },
    };
    const parsedUnsupported = parseCanonicalMetricObservation(unsupportedMethod, "team_xG");
    expect(parsedUnsupported.success).toBe(false);
    if (!parsedUnsupported.success) {
      expect(parsedUnsupported.issues.some((issue) =>
        issue.code === "invalid-provenance" && issue.path === "provenance.fetch_method",
      )).toBe(true);
    }
  });

  it("requires provenance basis to agree with the value and requires all provenance keys", () => {
    const mismatched = {
      ...cloneTeamXG(),
      provenance: {
        ...(TEAM_XG_PAYLOAD.provenance as Record<string, unknown>),
        measurement_basis: "rolling_average",
      },
    };
    const mismatchResult = parseCanonicalMetricObservation(mismatched, "team_xG");
    expect(mismatchResult.success).toBe(false);
    if (mismatchResult.success) return;
    expect(mismatchResult.issues.some((issue) => issue.code === "basis-provenance-mismatch")).toBe(true);

    const missingSampleSize = {
      ...cloneTeamXG(),
      provenance: {
        source_name: "MockProvider",
        timestamp: "2026-08-21T09:00:00Z",
        as_of_date: "2026-08-21",
        measurement_basis: "match_observation",
      },
    };
    const missingResult = parseCanonicalMetricObservation(missingSampleSize, "team_xG");
    expect(missingResult.success).toBe(false);
    if (missingResult.success) return;
    expect(missingResult.issues.some((issue) =>
      issue.code === "missing-key" && issue.path === "provenance.sample_size",
    )).toBe(true);
  });

  it("rejects wrong units, malformed time fields, and non-finite or negative values", () => {
    const wrongUnit = { ...cloneTeamXG(), unit: "corners" };
    const invalidTime = {
      ...cloneTeamXG(),
      provenance: {
        ...(TEAM_XG_PAYLOAD.provenance as Record<string, unknown>),
        timestamp: "yesterday",
        as_of_date: "2026-02-30",
      },
    };

    expect(parseCanonicalMetricObservation(wrongUnit, "team_xG").success).toBe(false);
    expect(parseCanonicalMetricObservation(invalidTime, "team_xG").success).toBe(false);
    expect(parseCanonicalMetricObservation({ ...cloneTeamXG(), value: -0.1 }, "team_xG").success)
      .toBe(false);
    expect(parseCanonicalMetricObservation({ ...cloneTeamXG(), value: Number.NaN }, "team_xG").success)
      .toBe(false);
  });

  it("rejects extra keys rather than silently accepting provider-specific near-matches", () => {
    const parsed = parseCanonicalMetricObservation({
      ...cloneTeamXG(),
      goals_scored: 2,
    }, "team_xG");

    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    expect(parsed.issues.some((issue) => issue.code === "unexpected-key" &&
      issue.path === "goals_scored",
    )).toBe(true);
  });
});

describe("canonical identity contract", () => {
  it("matches team, competition, event, and home/away orientation together", () => {
    const observation = parseTeamXG();
    expect(isSubjectForFixture(observation.subject, FIXTURE)).toBe(true);

    expect(isSubjectForFixture(observation.subject, {
      ...FIXTURE,
      canonical_event_id: "different-event",
    })).toBe(false);
    expect(isSubjectForFixture({
      ...observation.subject,
      canonical_team_id: "team-away",
    }, FIXTURE)).toBe(false);
    expect(isSubjectForFixture({
      ...observation.subject,
      canonical_competition_id: "different-league",
    }, FIXTURE)).toBe(false);
  });
});

describe("field lifecycle state machine", () => {
  it("starts unresolved while eligible sources still have turns", () => {
    expect(resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA"],
      source_attempts: [],
      global_deadline_expired: false,
    })).toMatchObject({
      status: "unresolved",
      pending_source_names: ["MockA"],
    });
  });

  it("retains observed data and provenance while later eligible sources remain pending", () => {
    const observation = parseTeamXG();
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA", "MockB"],
      source_attempts: [{
        source_name: "MockA",
        outcome: "observed",
        observation,
      }],
      global_deadline_expired: false,
    });

    expect(state.status).toBe("observed");
    if (state.status !== "observed") return;
    expect(state.observations[0].provenance.source_name).toBe("MockProvider");
    expect(state.pending_source_names).toEqual(["MockB"]);
  });

  it("marks disagreeing point-in-time values conflicting instead of choosing silently", () => {
    const first = parseTeamXG();
    const second = parseTeamXG({
      ...cloneTeamXG(),
      value: 1.91,
      provenance: {
        ...(TEAM_XG_PAYLOAD.provenance as Record<string, unknown>),
        source_name: "SecondMockProvider",
      },
    });
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA", "MockB"],
      source_attempts: [
        { source_name: "MockA", outcome: "observed", observation: first },
        { source_name: "MockB", outcome: "observed", observation: second },
      ],
      global_deadline_expired: false,
    });

    expect(state).toMatchObject({
      status: "conflicting",
      metric: "team_xG",
      conflict_reason: "different_value_or_point_in_time",
    });
  });

  it("keeps home and away observations of the same metric distinct rather than conflicting", () => {
    const home = parseTeamXG();
    const away = parseTeamXG({
      ...cloneTeamXG(),
      value: 0.91,
      subject: {
        ...(TEAM_XG_PAYLOAD.subject as Record<string, unknown>),
        canonical_team_id: "team-away",
        home_away_orientation: "away",
      },
    });
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      fixture_identity: FIXTURE,
      eligible_source_names: ["MockProvider"],
      source_attempts: [
        { source_name: "MockProvider", outcome: "observed", observation: home },
        { source_name: "MockProvider", outcome: "observed", observation: away },
      ],
      global_deadline_expired: false,
    });

    expect(state.status).toBe("observed");
    if (state.status === "observed") {
      expect(state.observations).toHaveLength(2);
      expect(state.observations.map(({ subject }) => subject.home_away_orientation)).toEqual(["home", "away"]);
    }
  });

  it("converts an observation with mismatched event identity into an identity-mismatch failure", () => {
    const mismatchedObservation = parseTeamXG({
      ...cloneTeamXG(),
      subject: {
        ...(TEAM_XG_PAYLOAD.subject as Record<string, unknown>),
        canonical_event_id: "different-event",
      },
    });
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      fixture_identity: FIXTURE,
      eligible_source_names: ["MockA"],
      source_attempts: [{
        source_name: "MockA",
        outcome: "observed",
        observation: mismatchedObservation,
      }],
      global_deadline_expired: false,
    });

    expect(state).toMatchObject({
      status: "exhausted",
      n_a_reason: "identity-mismatch",
      failures: [{ source_name: "MockA", reason: "identity-mismatch" }],
    });
  });

  it("returns explicit N/A only after every eligible source is resolved", () => {
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA"],
      source_attempts: [failureAttempt("MockA", "provider-no-data")],
      global_deadline_expired: false,
    });

    expect(state).toMatchObject({
      status: "exhausted",
      metric: "team_xG",
      n_a_reason: "provider-no-data",
      failures: [{ source_name: "MockA", reason: "provider-no-data" }],
    });
  });

  it("reports credential-unavailable separately when no source is eligible", () => {
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: [],
      source_attempts: [failureAttempt("CredentialedProvider", "credential-unavailable")],
      global_deadline_expired: false,
    });

    expect(state).toMatchObject({
      status: "exhausted",
      n_a_reason: "credential-unavailable",
    });
  });

  it("defers rather than declaring N/A when the deadline leaves an eligible source untouched", () => {
    const state = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA", "MockB"],
      source_attempts: [failureAttempt("MockA", "provider-no-data")],
      global_deadline_expired: true,
    });

    expect(state).toMatchObject({
      status: "deferred",
      reason: "global-deadline-expired",
      pending_source_names: ["MockB"],
      failures: [{ source_name: "MockA", reason: "provider-no-data" }],
    });
  });

  it("maps a bounded source timeout to exhaustion only when no eligible turn remains", () => {
    const perSourceTimeout = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA"],
      source_attempts: [{
        source_name: "MockA",
        outcome: "failed",
        reason: "timeout",
        timeout_scope: "source",
      }],
      global_deadline_expired: false,
    });
    const globalTimeout = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockA"],
      source_attempts: [{
        source_name: "MockA",
        outcome: "failed",
        reason: "timeout",
        timeout_scope: "global",
      }],
      global_deadline_expired: false,
    });

    expect(perSourceTimeout).toMatchObject({ status: "exhausted", n_a_reason: "timeout" });
    expect(globalTimeout).toMatchObject({
      status: "deferred",
      pending_source_names: ["MockA"],
    });
  });

  it.each(SOURCE_FAILURE_REASONS)(
    "maps %s to exhausted, deferred, or unresolved according to source exhaustion and deadline",
    (reason) => {
      expect(mapFailureReasonToLifecycleStatus(reason, {
        all_eligible_sources_resolved: true,
        global_deadline_expired: false,
      })).toBe("exhausted");
      expect(mapFailureReasonToLifecycleStatus(reason, {
        all_eligible_sources_resolved: false,
        global_deadline_expired: true,
      })).toBe("deferred");
      expect(mapFailureReasonToLifecycleStatus(reason, {
        all_eligible_sources_resolved: false,
        global_deadline_expired: false,
      })).toBe("unresolved");

      const sourceName = reason === "credential-unavailable" ? "LockedProvider" : "MockA";
      const exhausted = resolveFieldLifecycle({
        metric: "team_xG",
        eligible_source_names: reason === "credential-unavailable" ? [] : ["MockA"],
        source_attempts: [failureAttempt(sourceName, reason)],
        global_deadline_expired: false,
      });
      expect(exhausted).toMatchObject({ status: "exhausted", n_a_reason: reason });

      const deferred = resolveFieldLifecycle({
        metric: "team_xG",
        eligible_source_names: reason === "credential-unavailable"
          ? ["Fallback"]
          : ["MockA", "Fallback"],
        source_attempts: [failureAttempt(sourceName, reason)],
        global_deadline_expired: true,
      });
      expect(deferred).toMatchObject({
        status: "deferred",
        pending_source_names: ["Fallback"],
        failures: [{ source_name: sourceName, reason }],
      });
    },
  );

  it("composes one fixture payload with observed, exhausted, and deferred field states", () => {
    const observed = resolveFieldLifecycle({
      metric: "team_xG",
      eligible_source_names: ["MockXG"],
      source_attempts: [{
        source_name: "MockXG",
        outcome: "observed",
        observation: parseTeamXG(),
      }],
      global_deadline_expired: false,
    });
    const exhausted = resolveFieldLifecycle({
      metric: "corner_average_per_game",
      eligible_source_names: ["MockCorners"],
      source_attempts: [{
        source_name: "MockCorners",
        outcome: "failed",
        reason: "provider-no-data",
      }],
      global_deadline_expired: false,
    });
    const deferred = resolveFieldLifecycle({
      metric: "player_xG",
      eligible_source_names: ["MockPlayerXG"],
      source_attempts: [],
      global_deadline_expired: true,
    });

    const contract: CanonicalFixtureContract = {
      fixture: FIXTURE,
      fields: {
        team_xG: observed,
        corner_average_per_game: exhausted,
        player_xG: deferred,
      },
    };

    expect(contract.fields.team_xG?.status).toBe("observed");
    expect(contract.fields.corner_average_per_game?.status).toBe("exhausted");
    expect(contract.fields.player_xG?.status).toBe("deferred");
  });
});
