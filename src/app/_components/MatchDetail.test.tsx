import { describe, expect, it } from "vitest";
import type { DeepStatsVector } from "@/lib/engine/types";
import {
  cachedStatsFallbackNotice,
  deepStatCellInfo,
  hasPendingProviderEvidence,
  monteCarloEvidenceNotice,
  refreshOutcomeNotice,
} from "./MatchDetail";

function statsWithHomeXgProvenance(
  basis: "model_estimate" | "provider_stat",
  sourceNames: string[],
): DeepStatsVector {
  return {
    provenance: {
      fields: {
        home: {
          xg: {
            basis,
            sourceNames,
            sampleSize: null,
            note: "Poisson λ forecast for the target fixture.",
          },
        },
        away: {},
      },
    },
  } as unknown as DeepStatsVector;
}

describe("MatchDetail deep-stat provenance labels", () => {
  it("renders model estimates with an explicit model source even without provider names", () => {
    const info = deepStatCellInfo(statsWithHomeXgProvenance("model_estimate", []), "home", "xg", 1.236);

    expect(info).toMatchObject({
      value: "1.24",
      status: "MODEL ESTIMATE",
      source: "Source: Model Estimate",
    });
    expect(info.detail).toContain("Poisson λ forecast");
  });

  it("shows provider attribution as model-input lineage without claiming observed xG", () => {
    const info = deepStatCellInfo(statsWithHomeXgProvenance("model_estimate", ["ESPN"]), "home", "xg", 1.2);

    expect(info).toMatchObject({
      status: "MODEL ESTIMATE",
      source: "Source: Model Estimate · inputs: ESPN",
    });
    expect(info.detail).toContain("not a provider observation of this displayed value");
  });

  it("reads exact provider labels from canonical fieldSources", () => {
    const stats = {
      homeXga: 0.74,
      homeShotsAvg: 13,
      metadata: {
        fieldSources: {
          home: { xga: "StrikerAPI", shots: "PitchAPI" },
          away: {},
        },
      },
      provenance: {
        fields: {
          home: {
            xga: { basis: "provider_stat", sourceNames: [], sampleSize: null, note: "Provider xGA." },
            shots: { basis: "provider_stat", sourceNames: [], sampleSize: null, note: "Provider shots." },
          },
          away: {},
        },
      },
    } as unknown as DeepStatsVector;

    expect(deepStatCellInfo(stats, "home", "xga", stats.homeXga).source).toBe("Source: StrikerAPI");
    expect(deepStatCellInfo(stats, "home", "shots", stats.homeShotsAvg).source).toBe("Source: PitchAPI");
  });

  it("labels a shot-derived proxy as a model estimate and separates its input provider", () => {
    const stats = statsWithHomeXgProvenance("provider_stat", ["PitchAPI"]);
    stats.provenance!.fields.home.xg!.basis = "shot_proxy";

    const info = deepStatCellInfo(stats, "home", "xg", 1.236);

    expect(info.source).toBe("Source: Model Estimate · inputs: PitchAPI");
    expect(info.detail).toContain("not a provider observation of this displayed value");
  });

  it("shows profile-backed total shots as pending while eligible team lookups are still running", () => {
    const stats = {
      homeShotsAvg: null,
      provenance: {
        fields: { home: {}, away: {} },
        statsLookup: {
          status: "exhausted",
          reason: "Canonical stat providers completed.",
          sourcesAttempted: [],
          sourcesContributed: [],
          fieldStatuses: {},
        },
        teamProfileLookup: {
          status: "deferred",
          reason: "ESPN team profiles are still loading for Arsenal.",
          teams: { home: "deferred", away: "exhausted" },
          totalShots: { home: "deferred", away: "exhausted" },
          sourcesContributed: [],
        },
      },
    } as unknown as DeepStatsVector;

    expect(deepStatCellInfo(stats, "home", "shots", stats.homeShotsAvg)).toMatchObject({
      value: "PENDING",
      status: "PENDING",
    });
    expect(deepStatCellInfo(stats, "home", "shots", stats.homeShotsAvg).detail)
      .toContain("still loading for Arsenal");
  });

  it("uses an exhausted status for total shots only after that team's profile lookup completes", () => {
    const stats = {
      homeShotsAvg: null,
      provenance: {
        fields: { home: {}, away: {} },
        statsLookup: {
          status: "exhausted",
          reason: "Canonical stat providers completed.",
          sourcesAttempted: [],
          sourcesContributed: [],
          fieldStatuses: {},
        },
        teamProfileLookup: {
          status: "exhausted",
          reason: "Team profile providers completed without source-backed data.",
          teams: { home: "exhausted", away: "exhausted" },
          totalShots: { home: "exhausted", away: "exhausted" },
          sourcesContributed: [],
        },
      },
    } as unknown as DeepStatsVector;

    expect(deepStatCellInfo(stats, "home", "shots", stats.homeShotsAvg)).toMatchObject({
      value: "N/A",
      status: "EXHAUSTED",
    });
    expect(deepStatCellInfo(stats, "home", "shots", stats.homeShotsAvg).detail)
      .toContain("completed without source-backed data");
  });

  it("recognizes deferred provider work so incomplete results are not pinned in client cache", () => {
    const pendingStats = {
      provenance: {
        status: "pending",
        statsLookup: { status: "deferred" },
      },
    } as unknown as DeepStatsVector;
    const exhaustedStats = {
      provenance: {
        status: "rank-only",
        statsLookup: { status: "exhausted" },
      },
    } as unknown as DeepStatsVector;

    expect(hasPendingProviderEvidence(pendingStats)).toBe(true);
    expect(hasPendingProviderEvidence(exhaustedStats)).toBe(false);
    expect(hasPendingProviderEvidence(undefined)).toBe(false);
  });

  it("keeps Refresh All deferred and explains the provider lookup that is still pending", () => {
    const rankings = {
      B: {
        prediction: {
          deepStats: {
            provenance: {
              status: "pending",
              reason: "Some source work remains.",
              statsLookup: { status: "exhausted", reason: "Canonical providers completed." },
              teamProfileLookup: { status: "deferred", reason: "The team profile lookup is still running." },
            },
          },
        },
      },
    } as unknown as Parameters<typeof refreshOutcomeNotice>[0];

    expect(refreshOutcomeNotice(rankings)).toEqual({
      status: "deferred",
      reason: "The team profile lookup is still running. Some source work remains.",
    });
  });

  it("surfaces an exhausted Refresh All when rankings use a cached source snapshot", () => {
    const rankings = {
      B: {
        prediction: {
          deepStats: {
            provenance: {
              status: "qualified",
              reason: null,
              statsLookup: {
                status: "exhausted",
                reason: "The latest lookup exhausted providers; displaying the previously cached source-backed snapshot.",
                fallbackFromCache: true,
              },
            },
          },
        },
      },
    } as unknown as Parameters<typeof cachedStatsFallbackNotice>[0];

    expect(cachedStatsFallbackNotice(rankings)).toEqual({
      status: "exhausted",
      reason: "The latest lookup exhausted providers; displaying the previously cached source-backed snapshot.",
    });
    const freshRankings = {
      B: {
        prediction: {
          deepStats: {
            provenance: {
              status: "qualified",
              reason: null,
              statsLookup: {
                status: "exhausted",
                reason: "No cached fallback was used.",
                fallbackFromCache: false,
              },
            },
          },
        },
      },
    } as unknown as Parameters<typeof cachedStatsFallbackNotice>[0];
    expect(cachedStatsFallbackNotice(freshRankings)).toBeNull();
  });

  it("labels Monte Carlo as provisional while advanced-stat lookup is pending", () => {
    const notice = monteCarloEvidenceNotice({
      fields: { home: {}, away: {} },
      advancedEvidence: {
        home: { xg: false, xga: false, shots: false },
        away: { xg: false, xga: false, shots: false },
        minimumPerTeam: 2,
        requiredTotal: 4,
        observedTotal: 0,
        qualified: false,
        missing: ["home.xg", "home.xga", "away.xg", "away.xga"],
      },
      hasUsableEvidence: true,
      dataQuality: "Mixed",
      status: "pending",
      reason: "Canonical providers are still checking xG and xGA.",
    });

    expect(notice).toMatchObject({
      heading: "Provisional · provider lookup pending",
      fieldLabel: "Not yet available in this response; eligible source work may still be running",
      fields: "home.xg, home.xga, away.xg, away.xga",
    });
    expect(notice?.explanation).toContain("simulation frequencies");
  });

  it("labels Monte Carlo as rank-only when advanced evidence is unqualified", () => {
    const stats = statsWithHomeXgProvenance("model_estimate", []);
    const notice = monteCarloEvidenceNotice({
      ...stats.provenance!,
      advancedEvidence: {
        home: { xg: false, xga: false, shots: false },
        away: { xg: false, xga: false, shots: false },
        minimumPerTeam: 2,
        requiredTotal: 4,
        observedTotal: 0,
        qualified: false,
        missing: ["home.xg", "home.xga", "away.xg", "away.xga"],
      },
      hasUsableEvidence: true,
      dataQuality: "Mixed",
      status: "rank-only",
      reason: "Advanced source evidence was exhausted.",
    });

    expect(notice?.heading).toBe("Rank-only · not betting-qualified");
    expect(notice?.fieldLabel).toBe("Below the source-evidence threshold");
  });

  it("suppresses a number when field provenance is absent", () => {
    const info = deepStatCellInfo({} as DeepStatsVector, "home", "xg", 1.2);

    expect(info).toMatchObject({ value: "—", status: "UNKNOWN" });
    expect(info.source).toBeUndefined();
  });
});
