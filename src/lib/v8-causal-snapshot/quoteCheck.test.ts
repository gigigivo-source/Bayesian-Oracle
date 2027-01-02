import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import type { FetchLeagueRealOddsOptions, RealBookOdds } from "@/lib/va/realOddsFetcher";
import {
  checkV8SnapshotQuotes,
  loadLiveQuoteLeague,
  resetV8QuoteCacheForTests,
} from "./quoteCheck";
import { normalizedMarketProbabilities } from "./policy";
import { getV8SnapshotStore, MemoryV8SnapshotStore, resetV8SnapshotStoreForTests } from "./store";
import { resetHostBreakers } from "@/lib/httpClient";
import {
  diagnosticSuppressedWrites,
  runDiagnosticReadOnly,
} from "@/lib/diagnosticReadOnly";
import type { V8SnapshotPayload, V8SnapshotRow } from "./types";

const KICKOFF = "2027-10-24T16:00:00.000Z";
const NOW = new Date("2027-10-24T14:00:00.000Z");

function market(home = 2): V6LiveMarket {
  const probabilities = normalizedMarketProbabilities(home, 3.5, 4);
  if (!probabilities) throw new Error("invalid test market");
  return {
    home,
    draw: 3.5,
    away: 4,
    bookmaker: "Bet365",
    observedAt: "2027-10-24T13:00:00.000Z",
    timestampBasis: "client-observed-response",
    probabilities,
    overround: 1 / home + 1 / 3.5 + 1 / 4,
  };
}

function causalTimes(marketObservedAt: string): string[] {
  return [
    marketObservedAt,
    ...Array.from({ length: 10 }, (_, index) => `2027-10-24T12:${String(50 + index).padStart(2, "0")}:00.000Z`),
  ];
}

function row(): V8SnapshotRow {
  return {
    fixtureId: "fixture-1",
    kickoffAt: KICKOFF,
    leagueSlug: "eng.1",
    home: { name: "Arsenal", logo: null },
    away: { name: "Chelsea", logo: null },
    state: "pre",
    actual: null,
    form: { home: null, away: null },
    prediction: "2-1",
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    market: market(),
    marketDiagnostics: {
      fixtureId: "fixture-1",
      selectedBookmaker: "Bet365",
      skippedBookmakers: [],
      issues: [],
    },
  };
}

function liveQuotes(home = 2): RealBookOdds[] {
  return (["Home", "Draw", "Away"] as const).map((selection, index) => ({
    fixtureHome: "Arsenal",
    fixtureAway: "Chelsea",
    fixtureKickoff: KICKOFF,
    bookmaker: "Bet365",
    marketLabel: "h2h",
    line: null,
    selection,
    odds: [home, 3.5, 4][index]!,
  }));
}

async function publishSnapshot(): Promise<string> {
  const value = row();
  const payload: V8SnapshotPayload = {
    schemaVersion: 1,
    week: 8,
    season: "2027-28",
    leagueSlug: "eng.1",
    generatedAt: "2027-10-24T13:30:00.000Z",
    earliestKickoffAt: KICKOFF,
    cutoffAt: "2027-10-24T15:00:00.000Z",
    rows: [value],
    causalObservedAt: { "fixture-1": causalTimes(value.market!.observedAt) },
  };
  const record = await getV8SnapshotStore().insert({
    key: "2027-28:eng.1:MW8:v8",
    payload,
  });
  return record.id;
}

describe("V8 live quote loading", () => {
  beforeEach(() => {
    resetV8QuoteCacheForTests();
    resetV8SnapshotStoreForTests();
  });

  it("coalesces concurrent league requests and caches successful responses briefly", async () => {
    let now = NOW.getTime();
    const loader = vi.fn(async () => {
      await Promise.resolve();
      return liveQuotes();
    });
    const [a, b] = await Promise.all([
      loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => new Date(now) }),
      loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => new Date(now) }),
    ]);
    expect(loader).toHaveBeenCalledOnce();
    expect(a.rows).toHaveLength(3);
    expect(b.rows).toHaveLength(3);

    now += 1_000;
    await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => new Date(now) });
    expect(loader).toHaveBeenCalledOnce();
    now += 31_000;
    await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => new Date(now) });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("does not populate quote or flight caches during a diagnostic", async () => {
    const loader = vi.fn(async () => liveQuotes());
    await runDiagnosticReadOnly("live", async () => {
      await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => NOW });
      await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => NOW });
      expect(diagnosticSuppressedWrites()).toContainEqual(expect.objectContaining({
        kind: "cache",
        operation: "Map.set",
      }));
    });
    expect(loader).toHaveBeenCalledTimes(2);

    // A later ordinary request must not inherit diagnostic cache/flight state.
    await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => NOW });
    await loadLiveQuoteLeague("eng.1", new Date(KICKOFF), { loader, clock: () => NOW });
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("refuses in-memory snapshot fallback and advisory locks during diagnostics", async () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      await expect(runDiagnosticReadOnly("live", async () => {
        getV8SnapshotStore();
      })).rejects.toThrow("in-memory fallback is prohibited");

      const store = new MemoryV8SnapshotStore();
      let suppressed: ReturnType<typeof diagnosticSuppressedWrites> = [];
      await expect(runDiagnosticReadOnly("live", async () => {
        try {
          await store.withLock("eng.1", async () => "must not execute");
        } finally {
          suppressed = [...diagnosticSuppressedWrites()];
        }
      })).rejects.toThrow("advisory lock");
      // The scope records the refusal even though the operation fails closed.
      expect(suppressed).toContainEqual(expect.objectContaining({
        kind: "database",
        operation: "advisory lock",
      }));
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("does not cache an empty provider response as a false unavailable result", async () => {
    const loader = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(liveQuotes());
    await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("does not retry a successful empty league response as a transient outage", async () => {
    const loader = vi.fn(async () => []);
    await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    expect(loader).toHaveBeenCalledOnce();
  });

  it("retries a thrown transient provider failure once without caching the failure", async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error("provider 503"))
      .mockResolvedValueOnce(liveQuotes());
    const first = await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    const second = await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    expect(first.rows).toHaveLength(3);
    expect(second.rows).toHaveLength(3);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("keeps a persistent provider failure explicit and bounded", async () => {
    const loader = vi.fn(async () => { throw new Error("provider 503"); });
    await expect(loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW }))
      .rejects.toThrow("provider 503");
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("retries a reported transient HTTP 503 and returns the recovered rows", async () => {
    let calls = 0;
    const loader = vi.fn(async (
      _leagueSlug: string,
      _earliestKickoff?: Date | null,
      _forceRefresh?: boolean,
      options: FetchLeagueRealOddsOptions = {},
    ) => {
      calls += 1;
      if (calls === 1) {
        options.onFailure?.({ kind: "http", status: 503 });
        return [];
      }
      return liveQuotes();
    });
    const result = await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    expect(result.rows).toHaveLength(3);
    expect(result.providerFailure).toBeUndefined();
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("retries the real adapter once after a transient HTTP 503", async () => {
    const previousOddsKey = process.env.ODDS_API_KEY;
    const previousTheOddsKey = process.env.THE_ODDS_API_KEY;
    const response = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => body,
    }) as unknown as Response;
    const event = {
      home_team: "Arsenal",
      away_team: "Chelsea",
      commence_time: KICKOFF,
      bookmakers: [{
        key: "bet365",
        title: "Bet365",
        markets: [{
          key: "h2h",
          outcomes: [
            { name: "Arsenal", price: 2 },
            { name: "Chelsea", price: 4 },
            { name: "Draw", price: 3.5 },
          ],
        }],
      }],
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response(503, { message: "temporary" }))
      .mockResolvedValueOnce(response(200, [event]));
    vi.stubGlobal("fetch", fetchMock);
    process.env.ODDS_API_KEY = "test-key";
    delete process.env.THE_ODDS_API_KEY;
    resetHostBreakers();
    try {
      const result = await loadLiveQuoteLeague("eng.1", null, { clock: () => NOW });
      expect(result.rows).toHaveLength(3);
      expect(result.providerFailure).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      resetHostBreakers();
      if (previousOddsKey === undefined) delete process.env.ODDS_API_KEY;
      else process.env.ODDS_API_KEY = previousOddsKey;
      if (previousTheOddsKey === undefined) delete process.env.THE_ODDS_API_KEY;
      else process.env.THE_ODDS_API_KEY = previousTheOddsKey;
    }
  });
});

describe("checkV8SnapshotQuotes", () => {
  beforeEach(() => {
    resetV8QuoteCacheForTests();
    resetV8SnapshotStoreForTests();
  });

  it("loads the immutable row server-side and returns a current same-book check", async () => {
    const snapshotId = await publishSnapshot();
    const loader = vi.fn(async () => liveQuotes());
    const result = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], {
      loader,
      clock: () => NOW,
    });
    expect(result.status).toBe("ok");
    expect(result.status === "ok" && result.checks[0]).toMatchObject({
      fixtureId: "fixture-1",
      status: "current",
      bookmaker: "Bet365",
      market: "h2h",
      selection: "Home",
    });
    expect(loader).toHaveBeenCalledOnce();
  });

  it("enforces the fixture cutoff before kickoff without more provider calls", async () => {
    const snapshotId = await publishSnapshot();
    let now = new Date("2027-10-24T14:59:50.000Z");
    const loader = vi.fn(async () => liveQuotes());
    const options = { loader, clock: () => now };
    const before = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], options);
    expect(before.status === "ok" && before.checks[0]?.status).toBe("current");
    expect(loader).toHaveBeenCalledOnce();

    now = new Date("2027-10-24T15:00:00.000Z");
    const atCutoff = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], options);
    expect(atCutoff.status === "ok" && atCutoff.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "post_cutoff_quote",
    });
    expect(loader).toHaveBeenCalledOnce();

    now = new Date("2027-10-24T16:00:05.000Z");
    const afterKickoff = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], options);
    expect(afterKickoff.status === "ok" && afterKickoff.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "post_kickoff_quote",
    });
    expect(loader).toHaveBeenCalledOnce();
  });

  it("checks only an unlocked later fixture when an earlier fixture is locked", async () => {
    const first = row();
    const second = {
      ...row(),
      fixtureId: "fixture-2",
      kickoffAt: "2027-10-24T20:00:00.000Z",
      home: { name: "Liverpool", logo: null },
      away: { name: "Everton", logo: null },
      marketDiagnostics: {
        ...row().marketDiagnostics,
        fixtureId: "fixture-2",
      },
    };
    const payload: V8SnapshotPayload = {
      schemaVersion: 1,
      week: 8,
      season: "2027-28",
      leagueSlug: "eng.1",
      generatedAt: "2027-10-24T13:30:00.000Z",
      earliestKickoffAt: KICKOFF,
      cutoffAt: "2027-10-24T15:00:00.000Z",
      rows: [first, second],
      causalObservedAt: {
        "fixture-1": causalTimes(first.market!.observedAt),
        "fixture-2": causalTimes(second.market!.observedAt),
      },
    };
    const record = await getV8SnapshotStore().insert({
      key: "2027-28:eng.1:MW8:v8",
      payload,
    });
    const loader = vi.fn(async () => liveQuotes().map((quote) => ({
      ...quote,
      fixtureHome: "Liverpool",
      fixtureAway: "Everton",
      fixtureKickoff: second.kickoffAt,
    })));
    const result = await checkV8SnapshotQuotes(record.id, ["fixture-1", "fixture-2"], {
      loader,
      clock: () => new Date("2027-10-24T15:30:00.000Z"),
    });
    expect(loader).toHaveBeenCalledOnce();
    expect(result.status === "ok" && result.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "post_cutoff_quote",
    });
    expect(result.status === "ok" && result.checks[1]?.status).toBe("current");
  });

  it("returns explicit stale and quote_unavailable checks without changing the snapshot", async () => {
    const snapshotId = await publishSnapshot();
    const before = await getV8SnapshotStore().loadById(snapshotId);
    const stale = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], {
      loader: async () => liveQuotes(1.5),
      clock: () => NOW,
    });
    expect(stale.status === "ok" && stale.checks[0]?.status).toBe("stale");

    // Isolate the provider-outage case from the successful 30-second cache.
    resetV8QuoteCacheForTests();
    const missing = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], {
      loader: async () => [],
      clock: () => NOW,
    });
    expect(missing.status === "ok" && missing.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "same_bookmaker_h2h_quote_unavailable",
    });

    const unknown = await checkV8SnapshotQuotes(snapshotId, ["not-in-slate"], {
      loader: async () => liveQuotes(),
      clock: () => NOW,
    });
    expect(unknown.status === "ok" && unknown.checks[0]?.reason).toBe("fixture_not_in_snapshot");
    expect(await getV8SnapshotStore().loadById(snapshotId)).toEqual(before);
  });

  it("keeps HTTP 429 distinct from a missing market without retrying quota exhaustion", async () => {
    const snapshotId = await publishSnapshot();
    const loader = vi.fn(async (
      _leagueSlug: string,
      _earliestKickoff?: Date | null,
      _forceRefresh?: boolean,
      options: FetchLeagueRealOddsOptions = {},
    ) => {
      options.onFailure?.({ kind: "http", status: 429 });
      return [];
    });
    const result = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], {
      loader,
      clock: () => NOW,
    });
    expect(result.status === "ok" && result.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "live_quote_http_429",
    });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("reports a persistent HTTP 503 after exactly one retry", async () => {
    const snapshotId = await publishSnapshot();
    const loader = vi.fn(async (
      _leagueSlug: string,
      _earliestKickoff?: Date | null,
      _forceRefresh?: boolean,
      options: FetchLeagueRealOddsOptions = {},
    ) => {
      options.onFailure?.({ kind: "http", status: 503 });
      return [];
    });
    const result = await checkV8SnapshotQuotes(snapshotId, ["fixture-1"], {
      loader,
      clock: () => NOW,
    });
    expect(result.status === "ok" && result.checks[0]).toMatchObject({
      status: "quote_unavailable",
      reason: "live_quote_http_503",
    });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("accepts the legacy duplicate receipt without changing the immutable pick", async () => {
    const validId = await publishSnapshot();
    const valid = await getV8SnapshotStore().loadById(validId);
    if (!valid) throw new Error("missing valid snapshot");
    const legacyPayload = structuredClone(valid.payload);
    const observedAt = legacyPayload.rows[0]!.market!.observedAt;
    legacyPayload.causalObservedAt["fixture-1"] = [...causalTimes(observedAt), observedAt];
    const legacy = await getV8SnapshotStore().insert({ key: valid.key, payload: legacyPayload });

    const result = await checkV8SnapshotQuotes(legacy.id, ["fixture-1"], {
      loader: async () => liveQuotes(),
      clock: () => NOW,
    });
    expect(result.status === "ok" && result.checks[0]?.status).toBe("current");
    expect(result.status === "ok" && result.checks[0]?.snapshotProbability).toBeDefined();
  });

  it("rejects a previously stored market-only causal audit without calling the provider", async () => {
    const validId = await publishSnapshot();
    const valid = await getV8SnapshotStore().loadById(validId);
    if (!valid) throw new Error("missing valid snapshot");
    const invalidPayload = structuredClone(valid.payload);
    invalidPayload.causalObservedAt["fixture-1"] = [invalidPayload.rows[0]!.market!.observedAt];
    const invalid = await getV8SnapshotStore().insert({
      key: valid.key,
      payload: invalidPayload,
    });
    const loader = vi.fn(async () => liveQuotes());

    await expect(checkV8SnapshotQuotes(invalid.id, ["fixture-1"], { loader })).resolves.toEqual({
      status: "not_found",
      snapshotId: invalid.id,
    });
    expect(loader).not.toHaveBeenCalled();
  });

  it("returns not_found for an unknown snapshot without calling the provider", async () => {
    const loader = vi.fn(async () => liveQuotes());
    const result = await checkV8SnapshotQuotes("missing", ["fixture-1"], { loader });
    expect(result).toEqual({ status: "not_found", snapshotId: "missing" });
    expect(loader).not.toHaveBeenCalled();
  });
});
