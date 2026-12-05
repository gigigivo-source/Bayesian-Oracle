import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchFixture } from "./apiFootball";

function apiFixture(id: number, home: string, away: string) {
  return {
    fixture: { id, date: "2026-12-05T15:00:00Z", status: { short: "NS" } },
    teams: { home: { name: home }, away: { name: away } },
    league: { name: "Premier League" },
  };
}

function mockFixtures(fixtures: ReturnType<typeof apiFixture>[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ response: fixtures }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
}

describe("searchFixture", () => {
  beforeEach(() => {
    vi.stubEnv("API_FOOTBALL_KEY", "test-key");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("matches both full team names case-insensitively and in the right orientation", async () => {
    mockFixtures([apiFixture(101, "ARSENAL", "Chelsea")]);

    await expect(searchFixture("Arsenal", "CHELSEA", "2026-12-05")).resolves.toBe(101);
  });

  it("rejects a candidate where only the home team matches", async () => {
    mockFixtures([apiFixture(201, "Arsenal", "Burnley")]);

    await expect(searchFixture("Arsenal", "Chelsea", "2026-12-06")).resolves.toBeNull();
  });

  it("rejects a candidate where only the away team matches", async () => {
    mockFixtures([apiFixture(301, "Liverpool", "Chelsea")]);

    await expect(searchFixture("Arsenal", "Chelsea", "2026-12-07")).resolves.toBeNull();
  });

  it("does not treat prefix or partial-name matches as confident", async () => {
    mockFixtures([apiFixture(351, "Arsenal U21", "Chelsea U21")]);

    await expect(searchFixture("Arsenal", "Chelsea", "2026-12-08")).resolves.toBeNull();
  });

  it("rejects a reversed fixture and ambiguous duplicate candidates instead of guessing", async () => {
    mockFixtures([apiFixture(401, "Chelsea", "Arsenal")]);
    await expect(searchFixture("Arsenal", "Chelsea", "2026-12-09")).resolves.toBeNull();

    mockFixtures([
      apiFixture(402, "Arsenal", "Chelsea"),
      apiFixture(403, "Arsenal", "Chelsea"),
    ]);
    await expect(searchFixture("Arsenal", "Chelsea", "2026-12-10")).resolves.toBeNull();
  });

  it("rejects malformed dates and missing team names before lookup", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(searchFixture("Arsenal", "Chelsea", "12/05/2026")).resolves.toBeNull();
    await expect(searchFixture(" ", "Chelsea", "2026-12-11")).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
