import { describe, expect, it, beforeEach } from "vitest";
import {
  providerLatency,
  rankProviders,
  recordProviderFailure,
  recordProviderSuccess,
  resetProviderStats,
} from "./providerScore";

/**
 * Provider ranking is what makes source choice depend on the DEVICE rather than
 * on whichever network the code was written on. These tests pin the ordering
 * rules, because getting them wrong silently changes which data the user sees.
 */

describe("rankProviders", () => {
  beforeEach(() => resetProviderStats());

  it("keeps the caller's order when nothing has been measured", () => {
    const preferred = ["ESPN", "Openfootball", "SportScore"];
    expect(rankProviders(preferred)).toEqual(preferred);
  });

  it("puts a measured-fast provider ahead of an unknown one", () => {
    recordProviderSuccess("Openfootball", 200);
    expect(rankProviders(["ESPN", "Openfootball"])[0]).toBe("Openfootball");
  });

  it("puts an unknown provider ahead of a measured-slow one", () => {
    recordProviderSuccess("ESPN", 4000);
    recordProviderSuccess("ESPN", 4000);
    recordProviderSuccess("ESPN", 4000);
    const ranked = rankProviders(["ESPN", "Untested"]);
    expect(ranked[0]).toBe("Untested");
  });

  it("sorts a recently-failed provider last", () => {
    recordProviderSuccess("Slow", 5000);
    recordProviderSuccess("Slow", 5000);
    recordProviderSuccess("Slow", 5000);
    recordProviderFailure("Flaky");
    const ranked = rankProviders(["Flaky", "Slow", "Fresh"]);
    expect(ranked[ranked.length - 1]).toBe("Flaky");
  });

  it("orders two measured providers fastest first", () => {
    recordProviderSuccess("A", 900);
    recordProviderSuccess("B", 150);
    expect(rankProviders(["A", "B"])).toEqual(["B", "A"]);
  });

  it("is stable for equal scores", () => {
    recordProviderSuccess("A", 300);
    recordProviderSuccess("B", 300);
    expect(rankProviders(["A", "B"])).toEqual(["A", "B"]);
    expect(rankProviders(["B", "A"])).toEqual(["B", "A"]);
  });
});

describe("providerLatency", () => {
  beforeEach(() => resetProviderStats());

  it("returns null with no samples", () => {
    expect(providerLatency("nothing")).toBeNull();
  });

  it("reports the median, not the mean", () => {
    // A single 30s outlier must not condemn an otherwise fast provider.
    recordProviderSuccess("A", 100);
    recordProviderSuccess("A", 120);
    recordProviderSuccess("A", 30_000);
    expect(providerLatency("A")).toBe(120);
  });

  it("keeps only the most recent samples", () => {
    for (let i = 0; i < 20; i++) recordProviderSuccess("A", 5000);
    for (let i = 0; i < 8; i++) recordProviderSuccess("A", 100);
    // The 5s history has been pushed out entirely.
    expect(providerLatency("A")).toBe(100);
  });
});
