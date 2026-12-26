import { describe, expect, it } from "vitest";
import type { RealEngineInputs } from "@/lib/engine";
import type { FixtureLite } from "@/lib/espn";
import type { ResolvedXg } from "@/lib/engine/realLambdas";
import {
  resolveV5XgForFixture,
  v5XgFromCanonicalStats,
  v5XgFromResolvedXg,
} from "./v5-predictor-server";

function inputs(homeXg: number | null, awayXg: number | null): RealEngineInputs {
  return {
    stats: {
      home: { xg: homeXg },
      away: { xg: awayXg },
    },
  } as RealEngineInputs;
}

function resolved(homeXg: number | null, awayXg: number | null, homeSource = "aggregator", awaySource = "aggregator"): ResolvedXg {
  return {
    realHomeXG: homeXg,
    realAwayXG: awayXg,
    homeXgSource: homeSource,
    awayXgSource: awaySource,
  } as ResolvedXg;
}

describe("V5 canonical xG adapter", () => {
  it("reads only a complete finite canonical home.xg/away.xg pair", () => {
    expect(v5XgFromCanonicalStats(inputs(1.4, 0.8))).toEqual([1.4, 0.8]);
    expect(v5XgFromCanonicalStats(inputs(1.4, null))).toBeNull();
    expect(v5XgFromCanonicalStats(inputs(Number.NaN, 0.8))).toBeNull();
    expect(v5XgFromCanonicalStats(inputs(-1, 0.8))).toBeNull();
  });

  it("rejects shot proxies and league anchors instead of treating them as xG", () => {
    expect(v5XgFromResolvedXg(resolved(1.4, 0.8))).toEqual([1.4, 0.8]);
    expect(v5XgFromResolvedXg(resolved(1.4, 0.8, "proxy", "aggregator"))).toBeNull();
    expect(v5XgFromResolvedXg(resolved(1.4, 0.8, "aggregator", "anchor"))).toBeNull();
    expect(v5XgFromResolvedXg(resolved(null, 0.8))).toBeNull();
  });

  it("never reads current-match stats for post or past fixtures", async () => {
    const fixture = {
      date: "2020-01-01T15:00:00.000Z",
      state: "post",
    } as FixtureLite;
    const now = new Date("2020-01-01T14:00:00.000Z");
    expect(await resolveV5XgForFixture(fixture, now)).toBeNull();
    expect(await resolveV5XgForFixture({
      ...fixture,
      date: "2020-01-01T13:00:00.000Z",
      state: "pre",
    }, now)).toBeNull();
  });
});
