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
});
