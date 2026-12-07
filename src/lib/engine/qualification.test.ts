import { describe, expect, it } from "vitest";
import type { CanonicalFixtureFieldStates } from "../data/oracleContract";
import { assessAdvancedMetricQualification } from "./qualification";
import type { DeepStatsVector } from "./types";

type LifecycleMetric = "team_xG" | "team_xGA";

function observation(
  metric: LifecycleMetric,
  sourceName: string,
  fetchMethod?: "python_scraper" | "local_dataset" | "live",
) {
  return {
    metric,
    value: 1.2,
    provenance: {
      source_name: sourceName,
      ...(fetchMethod ? { fetch_method: fetchMethod } : {}),
    },
  };
}

function observedField(metric: LifecycleMetric, sourceName: string, fetchMethod?: "python_scraper" | "local_dataset" | "live") {
  return {
    [metric]: {
      metric,
      status: "observed",
      observations: [observation(metric, sourceName, fetchMethod)],
      failures: [],
      pending_source_names: [],
    },
  } as unknown as CanonicalFixtureFieldStates;
}

function exhaustedField(metric: LifecycleMetric): CanonicalFixtureFieldStates {
  return {
    [metric]: {
      metric,
      status: "exhausted",
      n_a_reason: "all-eligible-sources-exhausted",
      failures: [],
    },
  } as unknown as CanonicalFixtureFieldStates;
}

function mergeLifecycle(...fields: CanonicalFixtureFieldStates[]): CanonicalFixtureFieldStates {
  return Object.assign({}, ...fields);
}

function shotStats(
  source: string,
  fetchMethod?: "rest_api" | "python_scraper" | "local_dataset",
): DeepStatsVector {
  return {
    homeSotAvg: 5,
    awaySotAvg: 4,
    provenance: {
      homeSotAvg: { source, basis: "reported-stat", ...(fetchMethod ? { fetchMethod } : {}) },
      awaySotAvg: { source, basis: "reported-stat", ...(fetchMethod ? { fetchMethod } : {}) },
    },
  } as DeepStatsVector;
}

describe("advanced-stat betting qualification", () => {
  it("requires two observed canonical/deep-stat metrics and excludes local shot datasets", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: mergeLifecycle(
        observedField("team_xG", "StatsBomb"),
        observedField("team_xGA", "scrape-adapter", "python_scraper"),
      ),
      deepStats: shotStats("GitHubDatasets"),
    });

    expect(result).toMatchObject({ required: 2, observedCount: 2, qualifies: true });
    expect(result.metrics.map(({ metric, status }) => [metric, status])).toEqual([
      ["team_xG", "observed"],
      ["team_xGA", "observed"],
      ["shots_on_target", "unavailable"],
    ]);
    expect(result.reason).toContain("2/3 qualifying observed metrics; 2 required");
  });

  it("counts reported-stat shots on target as deep-stat lineage, separate from canonical lifecycle", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "API-Football"),
      deepStats: shotStats("StatsBomb"),
    });

    expect(result).toMatchObject({ required: 2, observedCount: 2, qualifies: true });
    expect(result.metrics[0]).toMatchObject({ metric: "team_xG", status: "observed" });
    expect(result.metrics[1]).toMatchObject({ metric: "team_xGA", status: "unavailable" });
    expect(result.metrics[2]).toMatchObject({ metric: "shots_on_target", status: "observed" });
    expect(result.metrics[2]?.sources).toEqual(["StatsBomb [live reported-stat]"]);
  });

  it("accepts explicitly tagged Python-scraper shots-on-target provenance", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: mergeLifecycle(
        observedField("team_xG", "API-Football"),
        observedField("team_xGA", "Understat"),
      ),
      deepStats: shotStats("soccerdata", "python_scraper"),
    });

    expect(result).toMatchObject({ required: 2, observedCount: 3, qualifies: true });
    expect(result.metrics[2]?.sources).toEqual(["soccerdata [python_scraper reported-stat]"]);
  });

  it("does not count exhausted lifecycle fields or local-dataset provenance", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: mergeLifecycle(
        observedField("team_xG", "API-Football"),
        exhaustedField("team_xGA"),
      ),
      deepStats: shotStats("LocalDataset"),
    });

    expect(result).toMatchObject({ required: 2, observedCount: 1, qualifies: false });
    expect(result.metrics[1]?.status).toBe("unavailable");
    expect(result.metrics[2]?.status).toBe("unavailable");
  });

  it("rejects an explicitly local_dataset lifecycle observation", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "Oracle Academy", "local_dataset"),
    });

    expect(result.observedCount).toBe(0);
    expect(result.qualifies).toBe(false);
  });

  it("rejects non-canonical lifecycle methods, unknown reported-stat sources, and shot-like lifecycle aliases", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: {
        ...observedField("team_xG", "StatsBomb", "live"),
        shots_on_target: {
          status: "observed",
          observations: [observation("team_xG", "API-Football")],
        },
      } as unknown as CanonicalFixtureFieldStates,
      deepStats: {
        homeSotAvg: 5,
        awaySotAvg: 4,
        provenance: {
          homeSotAvg: { source: "UnlistedProvider", basis: "reported-stat" },
          awaySotAvg: { source: "local-cache", basis: "reported-stat" },
        },
      } as DeepStatsVector,
    });

    expect(result.observedCount).toBe(0);
    expect(result.qualifies).toBe(false);
  });
});
