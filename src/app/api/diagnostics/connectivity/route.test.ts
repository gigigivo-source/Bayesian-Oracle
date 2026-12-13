import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/data/http", () => ({
  fetchWithTimeout: vi.fn(),
}));

import { GET } from "./route";
import { fetchWithTimeout } from "@/lib/data/http";

const KEY_ENV_NAMES = [
  "RAPIDAPI_KEY",
  "API_FOOTBALL_KEY",
  "FOOTBALL_API_KEY",
  "THE_ODDS_API_KEY",
  "ODDS_API_KEY",
  "STRIKERAPI_API_KEY",
  "PITCHAPI_API_KEY",
] as const;

interface ConnectivityPayload {
  results: Array<{
    host: string;
    requiresKey?: string;
    keyConfigured?: boolean;
  }>;
}

async function getKeyStatus(host: string) {
  const response = await GET(
    new Request("http://localhost/api/diagnostics/connectivity"),
  );
  const payload = (await response.json()) as ConnectivityPayload;
  return payload.results.find((result) => result.host === host);
}

describe("GET /api/diagnostics/connectivity key aliases", () => {
  beforeEach(() => {
    for (const name of KEY_ENV_NAMES) vi.stubEnv(name, "");
    vi.mocked(fetchWithTimeout).mockResolvedValue({
      status: "ok",
      data: "reachable",
      httpStatus: 200,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each(["RAPIDAPI_KEY", "API_FOOTBALL_KEY", "FOOTBALL_API_KEY"])(
    "recognizes %s as an API-Football key",
    async (keyName) => {
      vi.stubEnv(keyName, "  configured  ");

      const result = await getKeyStatus("api-football-v1.p.rapidapi.com");

      expect(result).toMatchObject({
        requiresKey: "RAPIDAPI_KEY",
        keyConfigured: true,
      });
    },
  );

  it.each(["THE_ODDS_API_KEY", "ODDS_API_KEY"])(
    "recognizes %s as an Odds API key",
    async (keyName) => {
      vi.stubEnv(keyName, "  configured  ");

      const result = await getKeyStatus("api.the-odds-api.com");

      expect(result).toMatchObject({
        requiresKey: "THE_ODDS_API_KEY",
        keyConfigured: true,
      });
    },
  );

  it.each([
    ["STRIKERAPI_API_KEY", "mcp.strikerapi.com"],
    ["PITCHAPI_API_KEY", "api.pitchapi.dev"],
  ])("reports %s for the matching provider probe", async (keyName, host) => {
    vi.stubEnv(keyName, "configured");
    const result = await getKeyStatus(host);
    expect(result).toMatchObject({ requiresKey: keyName, keyConfigured: true });
  });

  it("does not treat whitespace-only aliases as configured keys", async () => {
    vi.stubEnv("API_FOOTBALL_KEY", "   ");
    vi.stubEnv("ODDS_API_KEY", "\t");

    const apiFootball = await getKeyStatus("api-football-v1.p.rapidapi.com");
    const odds = await getKeyStatus("api.the-odds-api.com");

    expect(apiFootball?.keyConfigured).toBe(false);
    expect(odds?.keyConfigured).toBe(false);
  });
});
