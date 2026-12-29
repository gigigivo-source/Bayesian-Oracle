import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import type { RealBookOdds } from "@/lib/va/realOddsFetcher";
import {
  checkV8SnapshotQuotes,
  loadLiveQuoteLeague,
  resetV8QuoteCacheForTests,
} from "./quoteCheck";
import { normalizedMarketProbabilities } from "./policy";
import { getV8SnapshotStore, resetV8SnapshotStoreForTests } from "./store";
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

  it("does not cache an empty provider response as a false unavailable result", async () => {
    const loader = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(liveQuotes());
    await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    await loadLiveQuoteLeague("eng.1", null, { loader, clock: () => NOW });
    expect(loader).toHaveBeenCalledTimes(2);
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
