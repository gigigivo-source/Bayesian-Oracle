import { afterEach, describe, expect, it, vi } from "vitest";
import { lastCompletedRound, loadSeasonSchedule } from "./matchweek";

describe("matchweek provider request deadlines", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("uses a 30-second deadline for both GitHub schedule requests", async () => {
    const timeoutDelays: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeoutDelays.push(ms);
      return new AbortController().signal;
    });
    const fetchMock = vi.fn(async () => new Response("[]", {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await lastCompletedRound(new Date("2026-12-25T00:00:00Z"));
    await loadSeasonSchedule();

    expect(timeoutDelays).toEqual([30_000, 30_000]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
