import { describe, expect, it } from "vitest";
import { canCapturePreMatchForecast, PRE_MATCH_LOCK_WINDOW_MS } from "./provenance";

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

  describe("12-hour official-lock window", () => {
    it("defaults to a 12-hour window before kickoff", () => {
      expect(PRE_MATCH_LOCK_WINDOW_MS).toBe(12 * 60 * 60 * 1000);
    });

    it("captures only inside the final 12 hours before kickoff", () => {
      // 12h exactly (inclusive boundary)
      expect(canCapturePreMatchForecast("pre", "2026-12-13T00:00:00.000Z", now)).toBe(true);
      // 12h + 1s — outside the window
      expect(canCapturePreMatchForecast("pre", "2026-12-13T00:00:01.000Z", now)).toBe(false);
      // A day out — an early projection, not an official lock
      expect(canCapturePreMatchForecast("pre", "2026-12-13T12:00:00.000Z", now)).toBe(false);
      // Six hours out — comfortably inside
      expect(canCapturePreMatchForecast("pre", "2026-12-12T18:00:00.000Z", now)).toBe(true);
    });

    it("still rejects non-pre states and past kickoffs regardless of the window", () => {
      expect(canCapturePreMatchForecast("in", "2026-12-12T18:00:00.000Z", now)).toBe(false);
      expect(canCapturePreMatchForecast("post", "2026-12-12T18:00:00.000Z", now)).toBe(false);
      expect(canCapturePreMatchForecast("pre", "2026-12-12T06:00:00.000Z", now)).toBe(false);
    });

    it("lets display-only callers opt out of the window entirely", () => {
      expect(canCapturePreMatchForecast(
        "pre", "2026-12-13T12:00:00.000Z", now, { windowMs: null },
      )).toBe(true);
      // Opting out never re-enables non-pre or past-kickoff fixtures.
      expect(canCapturePreMatchForecast(
        "post", "2026-12-13T12:00:00.000Z", now, { windowMs: null },
      )).toBe(false);
      expect(canCapturePreMatchForecast(
        "pre", "2026-12-12T06:00:00.000Z", now, { windowMs: null },
      )).toBe(false);
    });

    it("supports an explicit window override", () => {
      expect(canCapturePreMatchForecast(
        "pre", "2026-12-13T12:00:00.000Z", now, { windowMs: 24 * 60 * 60 * 1000 },
      )).toBe(true);
      expect(canCapturePreMatchForecast(
        "pre", "2026-12-13T12:00:00.000Z", now, { windowMs: 60 * 60 * 1000 },
      )).toBe(false);
    });
  });
});
