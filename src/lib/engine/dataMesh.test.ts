import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildTeamStatProfile: vi.fn(),
  resilientJsonWithOutcome: vi.fn(),
  dbSelect: vi.fn(() => { throw new Error("database cache must not be accessed without DATABASE_URL"); }),
  dbInsert: vi.fn(),
  dbUpdate: vi.fn(),
}));

vi.mock("./sofascore", () => ({
  buildTeamStatProfile: mocks.buildTeamStatProfile,
}));

vi.mock("./httpClient", () => ({
  ESPN_REQUEST_TIMEOUT_MS: 30_000,
  resilientJsonWithOutcome: mocks.resilientJsonWithOutcome,
}));

vi.mock("@/db", () => ({
  db: {
    select: mocks.dbSelect,
    insert: mocks.dbInsert,
    update: mocks.dbUpdate,
  },
  pool: {},
}));

import { getCachedMeshProfile, getCachedMeshProfileWithStatus } from "./dataMesh";
import { diagnosticSuppressedWrites, runDiagnosticReadOnly } from "../diagnosticReadOnly";

function distribution(mean = 0, n = 0) {
  return { mean, std: 0, n };
}

function profile() {
  return {
    teamId: "espn-team-1",
    samples: 1,
    shots: distribution(12, 1),
    sot: distribution(),
    corners: distribution(),
    cards: distribution(),
    fouls: distribution(),
    offsides: distribution(),
    saves: distribution(),
    possession: distribution(),
    passes: distribution(),
    passAccuracy: distribution(),
    crosses: distribution(),
    longBalls: distribution(),
    tackles: distribution(),
    clearances: distribution(),
    interceptions: distribution(),
    blockedShots: distribution(),
  };
}

beforeEach(() => {
  mocks.buildTeamStatProfile.mockReset().mockResolvedValue(profile());
  mocks.resilientJsonWithOutcome.mockReset().mockResolvedValue({ kind: "response", data: null });
  mocks.dbSelect.mockClear();
  mocks.dbInsert.mockClear();
  mocks.dbUpdate.mockClear();
  vi.stubEnv("DATABASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getCachedMeshProfile", () => {
  it("uses provider-backed profiles when the optional database cache is not configured", async () => {
    const result = await getCachedMeshProfile("Arsenal", "eng.1");

    expect(mocks.buildTeamStatProfile).toHaveBeenCalledWith(
      "Arsenal", "eng.1", undefined, false, undefined,
      expect.objectContaining({ failedProviders: expect.any(Set) }),
    );
    expect(result?.shots).toEqual({ mean: 12, std: 0, n: 1 });
    expect(result?.providers).toEqual(["ESPN Boxscore"]);
    expect(result?.fieldSources).toEqual({ shots: ["ESPN Boxscore"] });
    expect(mocks.dbSelect).not.toHaveBeenCalled();
    expect(mocks.dbInsert).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it("bypasses write-through and blocked-write reporting in read-only mode", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://configured");

    await runDiagnosticReadOnly("live", async () => {
      const result = await getCachedMeshProfileWithStatus(
        "Arsenal", "eng.1", undefined, true, undefined, { readOnly: true },
      );

      expect(result.profile).not.toBeNull();
      expect(diagnosticSuppressedWrites()).toEqual([]);
    });

    expect(mocks.dbSelect).not.toHaveBeenCalled();
    expect(mocks.dbInsert).not.toHaveBeenCalled();
    expect(mocks.dbUpdate).not.toHaveBeenCalled();
  });

  it("retains failed secondary-provider context when a partial profile still exists", async () => {
    mocks.resilientJsonWithOutcome.mockResolvedValue({ kind: "transport-error", data: null });

    const result = await getCachedMeshProfileWithStatus("Arsenal", "eng.1");

    expect(result.profile).not.toBeNull();
    expect(result.status).toBe("available");
    expect(result.failedProviders).toContain("ESPN Core");
    expect(result.reason).toContain("some profile fields may be incomplete");
  });

  it("passes request cancellation through the profile mesh to ESPN fetches with a 30s budget", async () => {
    const controller = new AbortController();
    await getCachedMeshProfile("Arsenal", "eng.1", undefined, true, controller.signal);

    expect(mocks.buildTeamStatProfile).toHaveBeenCalledWith(
      "Arsenal", "eng.1", undefined, true, controller.signal,
      expect.objectContaining({ failedProviders: expect.any(Set) }),
    );
    expect(mocks.resilientJsonWithOutcome).toHaveBeenCalledWith(
      expect.stringContaining("sports.core.api.espn.com"),
      expect.objectContaining({
        signal: controller.signal,
        timeoutMs: 30_000,
        totalTimeoutMs: 30_000,
      }),
    );
  });

  it("keeps TheSportsDB identity lookups on the generic 3s budget", async () => {
    mocks.buildTeamStatProfile.mockResolvedValue(null);

    await getCachedMeshProfileWithStatus("Unknown Club", "eng.1");

    expect(mocks.resilientJsonWithOutcome).toHaveBeenCalledWith(
      expect.stringContaining("thesportsdb.com"),
      expect.objectContaining({ timeoutMs: 3_000, totalTimeoutMs: 3_000 }),
    );
  });

  it("rebuilds cached profiles that lack exact field attribution", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://configured");
    const legacyProfile = { ...profile(), providers: ["ESPN Boxscore"], providerCount: 1 };
    const cacheQuery = { from: vi.fn(), where: vi.fn(), orderBy: vi.fn(), limit: vi.fn() };
    cacheQuery.from.mockReturnValue(cacheQuery);
    cacheQuery.where.mockReturnValue(cacheQuery);
    cacheQuery.orderBy.mockReturnValue(cacheQuery);
    cacheQuery.limit.mockResolvedValue([{ updatedAt: new Date(), profile: legacyProfile }]);
    const existingQuery = { from: vi.fn(), where: vi.fn(), limit: vi.fn() };
    existingQuery.from.mockReturnValue(existingQuery);
    existingQuery.where.mockReturnValue(existingQuery);
    existingQuery.limit.mockResolvedValue([]);
    mocks.dbSelect.mockReturnValueOnce(cacheQuery as never).mockReturnValueOnce(existingQuery as never);

    const result = await getCachedMeshProfile("Arsenal", "eng.1");

    expect(mocks.buildTeamStatProfile).toHaveBeenCalledWith(
      "Arsenal", "eng.1", undefined, false, undefined,
      expect.objectContaining({ failedProviders: expect.any(Set) }),
    );
    expect(result?.fieldSources?.shots).toEqual(["ESPN Boxscore"]);
  });

  it("reports genuine successful no-data responses as exhausted", async () => {
    mocks.buildTeamStatProfile.mockResolvedValue(null);
    mocks.resilientJsonWithOutcome.mockResolvedValue({ kind: "response", data: null });

    const result = await getCachedMeshProfileWithStatus("Unknown Club", "eng.1");

    expect(result).toMatchObject({
      profile: null,
      status: "exhausted",
      reason: "Eligible profile providers completed without source-backed data.",
    });
  });

  it("keeps a soft-failed ESPN profile lookup deferred instead of reporting exhaustion", async () => {
    mocks.buildTeamStatProfile.mockImplementation(async (...args: unknown[]) => {
      const diagnostics = args[5] as { failedProviders: Set<string> };
      diagnostics.failedProviders.add("ESPN");
      return null;
    });
    mocks.resilientJsonWithOutcome.mockResolvedValue({ kind: "response", data: null });

    const result = await getCachedMeshProfileWithStatus("Arsenal", "eng.1");

    expect(result.profile).toBeNull();
    expect(result.status).toBe("deferred");
    expect(result.reason).toContain("ESPN");
    expect(result.reason).toContain("source exhaustion could not be verified");
  });

  it("does not start provider work for an already cancelled lookup", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(getCachedMeshProfile("Arsenal", "eng.1", undefined, true, controller.signal))
      .resolves.toBeNull();
    expect(mocks.buildTeamStatProfile).not.toHaveBeenCalled();
    expect(mocks.resilientJsonWithOutcome).not.toHaveBeenCalled();
  });
});
