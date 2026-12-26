import { describe, expect, it } from "vitest";
import {
  syncAutoRoutePredictions,
  type AutoSyncInput,
} from "./autoPersistence";

describe("auto-route persistence namespace guard", () => {
  it("refuses to persist a read-only SuperSport fallback under an existing model", async () => {
    const input: AutoSyncInput = {
      week: 17,
      model: "v8",
      fixtures: [{ home: "Arsenal", away: "Chelsea", kickoffAt: "2027-02-20T15:00:00.000Z", state: "pre" }],
      actuals: [null],
      predictions: [{
        Match: "Arsenal vs Chelsea",
        Category: "SUPERSPORT: CAUSAL CSV EP",
        Prediction: "1-0",
        Target_Pts: 20,
      }],
      now: new Date("2026-12-20T12:00:00.000Z"),
    };
    await expect(syncAutoRoutePredictions(input)).resolves.toMatchObject({
      status: "skipped",
      reason: "read_only_supersport_fallback",
    });
  });
});
