import { describe, expect, it } from "vitest";
import type { CanonicalFixtureFieldStates, CanonicalMetricKey } from "../data/oracleContract";
import { assessAdvancedMetricQualification, hasTrustedRealDeepStatValue } from "./qualification";
import type { DeepStatsProvenance, DeepStatsValueKey, DeepStatsVector } from "./types";

type LifecycleFetchMethod = "python_scraper" | "local_dataset" | "rest_api" | "live";

function observation(metric: CanonicalMetricKey, sourceName: string, fetchMethod?: LifecycleFetchMethod) {
  return {
    metric,
    value: 1.2,
    provenance: {
      source_name: sourceName,
      ...(fetchMethod ? { fetch_method: fetchMethod } : {}),
    },
  };
}

function observedField(
  metric: CanonicalMetricKey,
  sourceName: string,
  fetchMethod?: LifecycleFetchMethod,
): CanonicalFixtureFieldStates {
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

function mergeLifecycle(...fields: CanonicalFixtureFieldStates[]): CanonicalFixtureFieldStates {
  return Object.assign({}, ...fields);
}

interface DeepStatEntry {
  key: DeepStatsValueKey;
  value: number;
  source: string;
  basis: NonNullable<DeepStatsProvenance["basis"]>;
  samples?: number;
  fetchMethod?: NonNullable<DeepStatsProvenance["fetchMethod"]>;
}

function deepStats(...entries: DeepStatEntry[]): DeepStatsVector {
  const result: Record<string, unknown> = { provenance: {} as Record<string, DeepStatsProvenance> };
  const provenance = result.provenance as Record<string, DeepStatsProvenance>;
  for (const entry of entries) {
    result[entry.key] = entry.value;
    provenance[entry.key] = {
      source: entry.source,
      basis: entry.basis,
      ...(entry.samples !== undefined ? { samples: entry.samples } : {}),
      ...(entry.fetchMethod ? { fetchMethod: entry.fetchMethod } : {}),
    };
  }
  return result as unknown as DeepStatsVector;
}

describe("real-stat betting qualification", () => {
  it("requires only one trusted real-stat category and reports all six categories", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "API-Football", "rest_api"),
    });

    expect(result).toMatchObject({ required: 1, observedCount: 1, qualifies: true });
    expect(result.metrics.map(({ metric, status }) => [metric, status])).toEqual([
      ["team_xG", "observed"],
      ["team_xGA", "unavailable"],
      ["shots_on_target", "unavailable"],
      ["goals", "unavailable"],
      ["shots", "unavailable"],
      ["form", "unavailable"],
    ]);
    expect(result.reason).toContain("1/6 real-stat categories observed; 1 required");
  });

  it("accepts a known Python scraper as genuine reported goals evidence", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("goals_scored", "soccerdata", "python_scraper"),
    });

    expect(result).toMatchObject({ required: 1, observedCount: 1, qualifies: true });
    expect(result.metrics.find(({ metric }) => metric === "goals")?.sources).toEqual([
      "soccerdata [python_scraper]",
    ]);
  });

  it("accepts validated Understat Python-scraper archives as trusted xG evidence", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "Understat", "python_scraper"),
    });

    expect(result).toMatchObject({ required: 1, observedCount: 1, qualifies: true });
    expect(result.metrics.find(({ metric }) => metric === "team_xG")?.sources).toEqual([
      "Understat [python_scraper]",
    ]);
  });

  it.each([
    "Bzzoiro",
    "ESPN",
    "API-Football",
    "Understat",
    "FBref",
    "StatsBomb",
    "OpenFootAPI",
    "Highlightly",
    "SportScore",
    "TheSportsDB",
    "FotMob",
    "StrikerAPI",
    "PitchAPI",
    "SofaScoreExtra",
    "datafc",
  ])("accepts %s as trusted REST xG provenance", (sourceName) => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", sourceName, "rest_api"),
    });

    expect(result).toMatchObject({ required: 1, observedCount: 1, qualifies: true });
    expect(result.metrics.find(({ metric }) => metric === "team_xG")?.sources)
      .toEqual([`${sourceName} [rest_api]`]);
  });

  it("accepts sampled Bzzoiro rolling xG as trusted observed and form-derived evidence", () => {
    const result = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeXg",
        value: 1.5,
        source: "bzzoiro-team-avg",
        basis: "team-average",
        samples: 4,
      }),
      lambdaStatuses: {
        "λ Home Goals": {
          status: "form-derived",
          source: "bzzoiro-team-avg",
          samples: 4,
          reason: "Projected from Bzzoiro rolling xG for/against averages.",
        },
      },
    });

    expect(result.qualifies).toBe(true);
    expect(result.metrics.find(({ metric }) => metric === "team_xG")).toMatchObject({
      status: "observed",
      sources: ["bzzoiro-team-avg"],
    });
    expect(result.metrics.find(({ metric }) => metric === "form")).toMatchObject({
      status: "observed",
      sources: ["bzzoiro-team-avg [form-derived; n=4]"],
    });
  });

  it("does not count unknown, mock, test, or local-dataset xG provenance", () => {
    const unknown = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "UnlistedProvider"),
    });
    const mock = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "StatsBomb mock"),
    });
    const localXg = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("team_xG", "OpenFootball", "local_dataset"),
    });
    const unknownPython = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("goals_scored", "unknown-scraper", "python_scraper"),
    });

    for (const result of [unknown, mock, localXg, unknownPython]) {
      expect(result.observedCount).toBe(0);
      expect(result.qualifies).toBe(false);
    }
  });

  it("never upgrades OpenFootball local-dataset goals into betting evidence", () => {
    const result = assessAdvancedMetricQualification({
      statsFieldLifecycle: observedField("goals_scored", "OpenFootball", "local_dataset"),
    });

    expect(result.metrics.find(({ metric }) => metric === "goals")).toMatchObject({
      status: "unavailable",
      sources: [],
    });
    expect(result.qualifies).toBe(false);
  });

  it("keeps OpenFootball form eligible but rejects methodless reported goals and unknown evidence bases", () => {
    const openFootballGoals = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeGfAvg",
        value: 1.4,
        source: "OpenFootball completed league results",
        basis: "reported-stat",
        samples: 5,
      }),
    });
    const openFootballForm = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeGfAvg",
        value: 1.4,
        source: "OpenFootball completed league results",
        basis: "team-form",
        samples: 5,
      }),
    });
    const unknownBasis = assessAdvancedMetricQualification({
      deepStats: {
        homeShotsAvg: 12,
        provenance: {
          homeShotsAvg: { source: "StatsBomb", basis: "league-prior" as never, samples: 20 },
        },
      } as unknown as DeepStatsVector,
    });

    expect(openFootballGoals.metrics.find(({ metric }) => metric === "goals")?.status).toBe("unavailable");
    expect(openFootballForm.metrics.find(({ metric }) => metric === "form")?.status).toBe("observed");
    expect(unknownBasis.observedCount).toBe(0);
  });

  it("counts sampled form as its own category only when at least three games support it", () => {
    const underSampled = deepStats(
      { key: "homeGfAvg", value: 1.4, source: "ESPN", basis: "team-form", samples: 2 },
      { key: "awayGaAvg", value: 1.1, source: "ESPN", basis: "team-form", samples: 2 },
    );
    const sampled = deepStats(
      { key: "homeGfAvg", value: 1.4, source: "ESPN", basis: "team-form", samples: 3 },
      { key: "awayGaAvg", value: 1.1, source: "ESPN", basis: "team-form", samples: 5 },
    );

    expect(assessAdvancedMetricQualification({ deepStats: underSampled }).observedCount).toBe(0);
    const result = assessAdvancedMetricQualification({ deepStats: sampled });
    expect(result.metrics.find(({ metric }) => metric === "form")).toMatchObject({
      status: "observed",
      sources: ["ESPN"],
    });
    expect(result.metrics.find(({ metric }) => metric === "goals")?.status).toBe("unavailable");
    expect(result.qualifies).toBe(true);
  });

  it("accepts sampled lambda form lineage when the source and sample count are trustworthy", () => {
    const result = assessAdvancedMetricQualification({
      lambdaStatuses: {
        "λ Home Goals": {
          status: "form-derived",
          source: "ESPN + OpenFootball",
          samples: 4,
          reason: "Three or more historical matches support the form-derived rate.",
        },
      },
    });

    expect(result.metrics.find(({ metric }) => metric === "form")).toMatchObject({
      status: "observed",
      sources: ["ESPN + OpenFootball [form-derived; n=4]"],
    });
    expect(result.qualifies).toBe(true);
  });

  it("counts real reported goals and rejects finite values without trusted provenance", () => {
    const reported = deepStats(
      { key: "homeGfAvg", value: 1.5, source: "StatsBomb", basis: "reported-stat" },
    );
    const unproven = { homeGfAvg: 1.5 } as DeepStatsVector;

    expect(assessAdvancedMetricQualification({ deepStats: reported }).metrics.find(({ metric }) => metric === "goals")?.status)
      .toBe("observed");
    expect(assessAdvancedMetricQualification({ deepStats: unproven }).observedCount).toBe(0);
    expect(hasTrustedRealDeepStatValue(reported, "homeGfAvg")).toBe(true);
    expect(hasTrustedRealDeepStatValue(unproven, "homeGfAvg")).toBe(false);
  });

  it("requires supported real provenance and adequate samples for shot profile means", () => {
    const realProfile = deepStats(
      { key: "homeShotsAvg", value: 13, source: "SofaScore", basis: "profile-mean", samples: 8 },
    );
    const thinProfile = deepStats(
      { key: "homeShotsAvg", value: 13, source: "SofaScore", basis: "profile-mean", samples: 2 },
    );
    const marketOdds = deepStats(
      { key: "homeShotsAvg", value: 13, source: "SofaScore", basis: "market-odds", samples: 8 },
    );

    expect(assessAdvancedMetricQualification({ deepStats: realProfile }).metrics.find(({ metric }) => metric === "shots")?.status)
      .toBe("observed");
    expect(assessAdvancedMetricQualification({ deepStats: thinProfile }).metrics.find(({ metric }) => metric === "shots")?.status)
      .toBe("unavailable");
    expect(assessAdvancedMetricQualification({ deepStats: marketOdds }).observedCount).toBe(0);
  });

  it("accepts known REST/Python SOT sources and rejects unknown providers or invalid fetch methods", () => {
    const rest = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeSotAvg",
        value: 5,
        source: "StatsBomb",
        basis: "reported-stat",
        fetchMethod: "rest_api",
      }),
    });
    const python = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "awaySotAvg",
        value: 4,
        source: "soccerdata",
        basis: "reported-stat",
        fetchMethod: "python_scraper",
      }),
    });
    const unknownPython = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeSotAvg",
        value: 5,
        source: "unlisted-scraper",
        basis: "reported-stat",
        fetchMethod: "python_scraper",
      }),
    });
    const invalidMethod = assessAdvancedMetricQualification({
      deepStats: {
        homeSotAvg: 5,
        provenance: {
          homeSotAvg: { source: "StatsBomb", basis: "reported-stat", fetchMethod: "local_dataset" },
        },
      } as DeepStatsVector,
    });
    const mixedKnownAndUnknownSources = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeSotAvg",
        value: 5,
        source: "StatsBomb + Local Feed",
        basis: "reported-stat",
      }),
    });
    const spoofedProviderName = assessAdvancedMetricQualification({
      deepStats: deepStats({
        key: "homeSotAvg",
        value: 5,
        source: "Community StatsBomb Mirror",
        basis: "reported-stat",
      }),
    });

    expect(rest.metrics.find(({ metric }) => metric === "shots_on_target")?.status).toBe("observed");
    expect(python.metrics.find(({ metric }) => metric === "shots_on_target")?.status).toBe("observed");
    expect(unknownPython.observedCount).toBe(0);
    expect(invalidMethod.observedCount).toBe(0);
    expect(mixedKnownAndUnknownSources.observedCount).toBe(0);
    expect(spoofedProviderName.observedCount).toBe(0);
  });
});
