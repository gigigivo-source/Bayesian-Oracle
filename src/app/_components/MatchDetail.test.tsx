import { describe, expect, it } from "vitest";
import type { DeepStatsVector } from "@/lib/engine/types";
import { deepStatCellInfo } from "./MatchDetail";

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
      source: "Source: Model Estimate (Odds-Derived)",
    });
    expect(info.detail).toContain("Poisson λ forecast");
  });

  it("does not attribute a model estimate to provider inputs", () => {
    const info = deepStatCellInfo(statsWithHomeXgProvenance("model_estimate", ["ESPN"]), "home", "xg", 1.2);

    expect(info.source).toBe("Source: Model Estimate (Odds-Derived)");
    expect(info.detail).not.toContain("Sources: ESPN");
  });

  it("suppresses a number when field provenance is absent", () => {
    const info = deepStatCellInfo({} as DeepStatsVector, "home", "xg", 1.2);

    expect(info).toMatchObject({ value: "—", status: "UNKNOWN" });
    expect(info.source).toBeUndefined();
  });
});
