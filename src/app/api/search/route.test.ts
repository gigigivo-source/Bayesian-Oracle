import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchScoreboardWithStatus: vi.fn() }));

vi.mock("@/lib/espn", () => ({ fetchScoreboardWithStatus: mocks.fetchScoreboardWithStatus }));

beforeEach(() => {
  vi.resetModules();
  mocks.fetchScoreboardWithStatus.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

async function search() {
  const { GET } = await import("./route");
  return GET(new Request("https://app.test/api/search?q=arsenal"));
}

function arsenalFixture() {
  return {
    id: "event-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-12-20T15:00:00.000Z",
    state: "pre",
    home: { name: "Arsenal", shortName: "Arsenal" },
    away: { name: "Chelsea", shortName: "Chelsea" },
  };
}

describe("GET /api/search feed availability", () => {
  it("reports a provider outage instead of a valid no-matches result", async () => {
    mocks.fetchScoreboardWithStatus.mockResolvedValue({ fixtures: [], available: false });

    const first = await search();
    const firstBody = await first.json();
    const callsAfterRefresh = mocks.fetchScoreboardWithStatus.mock.calls.length;

    expect(firstBody).toMatchObject({
      results: [],
      availability: "unavailable",
      cached: false,
      stale: false,
    });
    expect(firstBody.failedRequests).toBeGreaterThan(0);

    const second = await search();
    const secondBody = await second.json();
    expect(secondBody).toMatchObject({ availability: "unavailable", cached: true });
    expect(mocks.fetchScoreboardWithStatus).toHaveBeenCalledTimes(callsAfterRefresh);
  });

  it("reports a successful empty scan as available with no matches", async () => {
    mocks.fetchScoreboardWithStatus.mockResolvedValue({ fixtures: [], available: true });

    const response = await search();
    const body = await response.json();

    expect(body).toMatchObject({ results: [], availability: "available", cached: false, stale: false });
    expect(body.failedRequests).toBe(0);
    expect(mocks.fetchScoreboardWithStatus).toHaveBeenCalledTimes(22);
    expect(mocks.fetchScoreboardWithStatus.mock.calls.every(([slug, day]) => slug === "all" && typeof day === "string" && day.length === 8)).toBe(true);
  });

  it("labels partial results as degraded and does not claim the scan is fully cached", async () => {
    let calls = 0;
    mocks.fetchScoreboardWithStatus.mockImplementation(async (slug: string) => {
      const isFirstDay = calls++ === 0;
      return slug === "all" && isFirstDay
        ? { fixtures: [arsenalFixture()], available: true }
        : { fixtures: [], available: false };
    });

    const response = await search();
    const body = await response.json();

    expect(body).toMatchObject({
      availability: "degraded",
      cached: false,
      stale: false,
      results: [expect.objectContaining({ id: "event-1" })],
    });
    expect(body.failedRequests).toBeGreaterThan(0);
  });

  it("keeps stale fixtures on total failure and retries that degraded snapshot quickly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-12T12:00:00.000Z"));
    mocks.fetchScoreboardWithStatus.mockResolvedValue({ fixtures: [arsenalFixture()], available: true });

    const initial = await search();
    expect((await initial.json()).results).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-12T12:06:00.000Z"));
    mocks.fetchScoreboardWithStatus.mockResolvedValue({ fixtures: [], available: false });
    const failedCallsBeforeRefresh = mocks.fetchScoreboardWithStatus.mock.calls.length;
    const staleResponse = await search();
    const staleBody = await staleResponse.json();
    expect(staleBody).toMatchObject({
      availability: "degraded",
      stale: true,
      cached: false,
      results: [expect.objectContaining({ id: "event-1" })],
    });

    const failedCallsAfterRefresh = mocks.fetchScoreboardWithStatus.mock.calls.length;
    vi.setSystemTime(new Date("2026-12-12T12:06:31.000Z"));
    const retryResponse = await search();
    const retryBody = await retryResponse.json();
    expect(retryBody).toMatchObject({ availability: "degraded", stale: true, cached: false });
    expect(mocks.fetchScoreboardWithStatus.mock.calls.length - failedCallsAfterRefresh).toBe(22);
    expect(failedCallsAfterRefresh).toBeGreaterThan(failedCallsBeforeRefresh);
  });
});
