import { describe, expect, it } from "vitest";
import { oddsMovementToContext, type OddsMovement } from "./oracle";

describe("oddsMovementToContext", () => {
  const movement: OddsMovement = {
    opening: 2,
    current: 1.8,
    direction: "shortening",
  };

  it("does not treat opening-to-current prices as a six-hour window without source provenance", () => {
    expect(oddsMovementToContext(movement)).toBeNull();
    expect(oddsMovementToContext({ ...movement, movementWindowHours: 1 })).toBeNull();
    expect(oddsMovementToContext({ ...movement, movementWindowHours: 5.5 })).toBeNull();
  });

  it("normalizes movement only when the provider confirms an exact six-hour window", () => {
    const context = oddsMovementToContext({ ...movement, movementWindowHours: 6 });

    expect(context).toMatchObject({
      dataAvailable: true,
      stable: false,
      direction: "shortening",
    });
    expect(context?.maxMovePctLast6h).toBeCloseTo(10, 8);
  });

  it("rejects invalid odds even when a six-hour window is reported", () => {
    expect(oddsMovementToContext({
      opening: 0,
      current: 1.8,
      direction: "shortening",
      movementWindowHours: 6,
    })).toBeNull();
  });
});
