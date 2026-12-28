import { describe, expect, it } from "vitest";
import { tierFor } from "./_components/tokens";

describe("prediction display tiers", () => {
  it("gives SuperSport EP a 20-point exact-score target and failures zero stake", () => {
    expect(tierFor("SUPERSPORT: CAUSAL CSV EP")).toMatchObject({ tier: "snipe", pts: 20 });
    expect(tierFor("SUPERSPORT: DATA INSUFFICIENT")).toMatchObject({ tier: "insufficient", pts: 0 });
    expect(tierFor("SUPERSPORT: UNAVAILABLE")).toMatchObject({ tier: "insufficient", pts: 0 });
  });

  it("does not turn an unrecognized category into a 10-point lock", () => {
    expect(tierFor("SOMETHING: UNRECOGNIZED")).toMatchObject({ tier: "review", pts: 0 });
    expect(tierFor("LOCK: Unknown")).toMatchObject({ tier: "review", pts: 0 });
  });

  it("lets backend status override stale failure category metadata", () => {
    expect(tierFor("V8: DATA INSUFFICIENT", null, "ready")).toMatchObject({
      tier: "snipe",
      pts: 20,
      label: "V8 Ensemble",
    });
    expect(tierFor("SUPERSPORT: UNAVAILABLE", null, "ready")).toMatchObject({
      tier: "snipe",
      pts: 20,
      label: "SuperSport causal CSV EP",
    });
    expect(tierFor("V8: NO-CHEAT ENSEMBLE", null, "data_insufficient")).toMatchObject({
      tier: "insufficient",
      pts: 0,
      label: "Data insufficient",
    });
    expect(tierFor("V8: NO-CHEAT ENSEMBLE", null, "unavailable")).toMatchObject({
      tier: "insufficient",
      pts: 0,
      label: "Unavailable",
    });
  });
});
