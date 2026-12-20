import { describe, expect, it } from "vitest";
import { canCapturePreMatchForecast } from "./provenance";

describe("ranking-performance provenance", () => {
  const now = Date.parse("2026-12-12T12:00:00.000Z");

  it("accepts only a pre-state fixture whose kickoff is still in the future", () => {
    expect(canCapturePreMatchForecast("pre", "2026-12-12T12:01:00.000Z", now)).toBe(true);
    expect(canCapturePreMatchForecast("pre", "2026-12-12T12:00:00.000Z", now)).toBe(false);
    expect(canCapturePreMatchForecast("pre", "2026-12-12T11:59:00.000Z", now)).toBe(false);
    expect(canCapturePreMatchForecast("in", "2026-12-12T13:00:00.000Z", now)).toBe(false);
    expect(canCapturePreMatchForecast("post", "2026-12-12T13:00:00.000Z", now)).toBe(false);
    expect(canCapturePreMatchForecast("pre", "not-a-date", now)).toBe(false);
    expect(canCapturePreMatchForecast("pre", null, now)).toBe(false);
  });

  it("allows capture anytime before kickoff — no timing window", () => {
    // An early projection days ahead is still eligible; the strictly-higher
    // dataCompletenessScore gate decides which capture becomes the lock.
    expect(canCapturePreMatchForecast("pre", "2026-12-15T18:00:00.000Z", now)).toBe(true);
    expect(canCapturePreMatchForecast("pre", "2027-06-01T18:00:00.000Z", now)).toBe(true);
    // …but never once kickoff passes or the match is no longer pre-match.
    expect(canCapturePreMatchForecast("in", "2026-12-15T18:00:00.000Z", now)).toBe(false);
    expect(canCapturePreMatchForecast("post", "2026-12-15T18:00:00.000Z", now)).toBe(false);
  });
});
