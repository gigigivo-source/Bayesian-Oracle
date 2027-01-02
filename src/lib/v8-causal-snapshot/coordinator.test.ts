import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import { coordinateV8Snapshot, materializeV8Snapshot } from "./coordinator";
import { normalizedMarketProbabilities, slateTiming } from "./policy";
import { MemoryV8SnapshotStore } from "./store";
import type { V8SnapshotDraft, V8SnapshotRow } from "./types";

const NOW = new Date("2027-10-24T13:30:00.000Z");
const KICKOFF = "2027-10-24T16:00:00.000Z";
const fixtures: FixtureLite[] = [{
  id: "fixture-1",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: KICKOFF,
  state: "pre",
  statusDetail: "Scheduled",
  venue: null,
  neutralSite: false,
  home: { name: "Arsenal", logo: null } as FixtureLite["home"],
  away: { name: "Chelsea", logo: null } as FixtureLite["away"],
}];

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

function draft(home = 2, prediction = "2-1"): V8SnapshotDraft {
  const snapshotMarket = market(home);
  const row: V8SnapshotRow = {
    fixtureId: fixtures[0]!.id,
    kickoffAt: KICKOFF,
    leagueSlug: "eng.1",
    home: { name: "Arsenal", logo: null },
    away: { name: "Chelsea", logo: null },
    state: "pre",
    actual: null,
    form: { home: null, away: null },
    prediction,
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    market: snapshotMarket,
    marketDiagnostics: {
      fixtureId: fixtures[0]!.id,
      selectedBookmaker: "Bet365",
      skippedBookmakers: [],
      issues: [],
    },
  };
  return {
    rows: [row],
    causalObservedAt: { "fixture-1": causalTimes(snapshotMarket.observedAt) },
    settlement: {
      fixtures: [{ home: "Arsenal", away: "Chelsea", kickoffAt: KICKOFF, state: "pre" }],
      predictions: [{ Match: "Arsenal vs Chelsea", Category: row.category, Prediction: prediction, Target_Pts: 20 }],
      actuals: [null],
    },
  };
}

function input(store: MemoryV8SnapshotStore, clock: () => Date, generate: () => Promise<V8SnapshotDraft | null>) {
  const timing = slateTiming(fixtures)!;
  return {
    key: "2027-28:eng.1:MW8:v8",
    week: 8,
    season: "2027-28",
    leagueSlug: "eng.1",
    fixtures,
    actuals: [null],
    timing,
    generate,
    store,
    clock,
  };
}

async function run(inputValue: Parameters<typeof coordinateV8Snapshot>[0]) {
  const result = await coordinateV8Snapshot(inputValue);
  if (result.status === "unavailable") throw new Error(result.reason);
  return result;
}

describe("coordinateV8Snapshot", () => {
  let store: MemoryV8SnapshotStore;
  let now: Date;

  beforeEach(() => {
    store = new MemoryV8SnapshotStore();
    now = new Date(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("publishes once and serves the immutable prediction on cache hits", async () => {
    let calls = 0;
    const generate = vi.fn(async () => {
      calls += 1;
      return draft(2, "2-1");
    });
    const first = await run(input(store, () => now, generate));
    expect(first.status).toBe("published");
    expect(first.response.fixtures[0]?.prediction).toBe("2-1");
    expect(first.record.payload.generatedAt).toBe(NOW.toISOString());

    now = new Date("2027-10-24T13:45:00.000Z");
    const second = await run(input(store, () => now, async () => {
      throw new Error("must not regenerate a fresh snapshot");
    }));
    expect(second.status).toBe("served");
    expect(second.record.id).toBe(first.record.id);
    expect(second.response.fixtures[0]?.prediction).toBe("2-1");
    expect(calls).toBe(1);
  });

  it("refreshes at the one-hour boundary without changing old rows", async () => {
    const first = await run(input(store, () => now, async () => draft(2, "2-1")));
    expect(first.status).toBe("published");
    const oldPayload = JSON.stringify(first.record.payload);

    now = new Date("2027-10-24T14:30:00.000Z");
    const refreshed = await run(input(store, () => now, async () => draft(2.1, "1-0")));
    expect(refreshed.status).toBe("published");
    expect(refreshed.record.id).not.toBe(first.record.id);
    expect(refreshed.response.fixtures[0]?.prediction).toBe("1-0");
    expect(JSON.stringify(first.record.payload)).toBe(oldPayload);
  });

  it("permanently freezes at the cutoff and never invokes the generator again", async () => {
    const first = await run(input(store, () => now, async () => draft(2, "2-1")));
    expect(first.status).toBe("published");
    now = new Date(first.record.payload.cutoffAt);
    const generate = vi.fn(async () => draft(2.1, "0-1"));
    const frozen = await run(input(store, () => now, generate));
    expect(frozen.status).toBe("served");
    expect(frozen.response.snapshot.locked).toBe(true);
    expect(frozen.response.snapshot.nextUpdateAt).toBeNull();
    expect(frozen.response.fixtures[0]?.prediction).toBe("2-1");
    expect(frozen.response.fixtures[0]?.market?.home).toBe(2);
    expect(generate).not.toHaveBeenCalled();
  });


  it("projects independent fixture locks without regenerating the slate", async () => {
    const first = await run(input(store, () => now, async () => draft()));
    const laterKickoff = "2027-10-24T20:00:00.000Z";
    const laterRow = {
      ...first.record.payload.rows[0]!,
      fixtureId: "fixture-2",
      kickoffAt: laterKickoff,
    };
    const record = {
      ...first.record,
      payload: {
        ...first.record.payload,
        rows: [...first.record.payload.rows, laterRow],
      },
    };
    const laterFixtures = [
      ...fixtures,
      { ...fixtures[0]!, id: "fixture-2", date: laterKickoff },
    ];
    const response = materializeV8Snapshot(
      record,
      laterFixtures,
      [null, null],
      new Date("2027-10-24T16:00:00.000Z"),
    );
    expect(response.fixtures[0]).toMatchObject({
      cutoffAt: "2027-10-24T15:00:00.000Z",
      locked: true,
    });
    expect(response.fixtures[1]).toMatchObject({
      cutoffAt: "2027-10-24T19:00:00.000Z",
      locked: false,
    });
  });

  it("does not serve a corrupted stored row after the cutoff", async () => {
    const first = await run(input(store, () => now, async () => draft()));
    const corrupted = structuredClone(first.record.payload);
    corrupted.rows[0]!.market = null;
    await store.insert({ key: first.record.key, payload: corrupted });
    now = new Date(first.record.payload.cutoffAt);
    const generate = vi.fn(async () => draft());
    const result = await coordinateV8Snapshot(input(store, () => now, generate));
    expect(result).toMatchObject({ status: "unavailable" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("does not serve a stored ready row with an incomplete causal audit after the cutoff", async () => {
    const first = await run(input(store, () => now, async () => draft()));
    const corrupted = structuredClone(first.record.payload);
    corrupted.causalObservedAt["fixture-1"] = [corrupted.rows[0]!.market!.observedAt];
    await store.insert({ key: first.record.key, payload: corrupted });
    now = new Date(first.record.payload.cutoffAt);
    const generate = vi.fn(async () => draft());

    const result = await coordinateV8Snapshot(input(store, () => now, generate));
    expect(result).toMatchObject({ status: "unavailable" });
    expect(generate).not.toHaveBeenCalled();
  });

  it("serializes concurrent generation into one provider flight", async () => {
    let calls = 0;
    const generate = vi.fn(async () => {
      calls += 1;
      await Promise.resolve();
      return draft();
    });
    const [a, b] = await Promise.all([
      run(input(store, () => now, generate)),
      run(input(store, () => now, generate)),
    ]);
    expect(calls).toBe(1);
    expect(a.status).toBe("published");
    expect(b.status).toBe("served");
    expect(a.record.id).toBe(b.record.id);
  });

  it("refreshes a changed schedule before the freeze", async () => {
    await run(input(store, () => now, async () => draft()));
    const changedFixtures = [{ ...fixtures[0]!, date: "2027-10-24T17:00:00.000Z" }];
    const changedTiming = slateTiming(changedFixtures)!;
    const changedDraft = draft(2.1, "1-0");
    changedDraft.rows[0]!.kickoffAt = changedFixtures[0]!.date;
    changedDraft.settlement.fixtures[0]!.kickoffAt = changedFixtures[0]!.date;
    now = new Date("2027-10-24T13:45:00.000Z");
    const result = await run({
      ...input(store, () => now, async () => changedDraft),
      fixtures: changedFixtures,
      timing: changedTiming,
    });
    expect(result.status).toBe("published");
    expect(result.response.fixtures[0]?.kickoffAt).toBe(changedFixtures[0]!.date);
  });

  it("fails closed rather than serving a mismatched schedule after the freeze", async () => {
    await run(input(store, () => now, async () => draft()));
    const changedFixtures = [{ ...fixtures[0]!, date: "2027-10-24T17:00:00.000Z" }];
    const changedTiming = slateTiming(changedFixtures)!;
    now = new Date(changedTiming.cutoffAt);
    const generate = vi.fn(async () => draft());
    const result = await coordinateV8Snapshot({
      ...input(store, () => now, generate),
      fixtures: changedFixtures,
      timing: changedTiming,
    });
    expect(result.status).toBe("unavailable");
    expect(generate).not.toHaveBeenCalled();
  });

  it("serves the immutable version when a refresh crosses the lock without a draft", async () => {
    const first = await run(input(store, () => now, async () => draft(2, "2-1")));
    now = new Date("2027-10-24T14:30:00.000Z");
    const result = await run(input(store, () => now, async () => {
      now = new Date("2027-10-24T15:00:00.000Z");
      return null;
    }));
    expect(result.status).toBe("served");
    expect(result.record.id).toBe(first.record.id);
    expect(result.response.fixtures[0]?.prediction).toBe("2-1");
    expect(result.response.snapshot.locked).toBe(true);
  });

  it("never falls back to an old schedule when refresh fails", async () => {
    await run(input(store, () => now, async () => draft()));
    const changedFixtures = [{
      ...fixtures[0]!,
      home: { ...fixtures[0]!.home, name: "Liverpool" },
    }];
    now = new Date("2027-10-24T13:45:00.000Z");
    await expect(coordinateV8Snapshot({
      ...input(store, () => now, async () => {
        throw new Error("refresh failed");
      }),
      fixtures: changedFixtures,
    })).rejects.toThrow("refresh failed");
  });

  it("rejects a draft whose fixture identity does not match the requested slate", async () => {
    const invalid = draft();
    invalid.rows[0]!.fixtureId = "another-fixture";
    const result = await coordinateV8Snapshot(input(store, () => now, async () => invalid));
    expect(result).toMatchObject({ status: "unavailable", reason: "snapshot_schedule_mismatch" });
    expect(await store.loadLatest(input(store, () => now, async () => null).key)).toBeNull();
  });

  it("does not append a candidate when publication crosses the lock", async () => {
    const cutoff = slateTiming(fixtures)!.cutoffAt;
    let clockCalls = 0;
    const clock = () => new Date(clockCalls++ === 4 ? cutoff : NOW);
    const result = await coordinateV8Snapshot(input(store, clock, async () => draft()));
    expect(result).toMatchObject({ status: "unavailable", reason: "snapshot_lock_passed" });
    expect(await store.loadLatest(input(store, () => now, async () => null).key)).toBeNull();
  });

  it("does not publish a draft whose observations crossed the lock", async () => {
    const invalid = draft();
    invalid.rows[0]!.market = { ...invalid.rows[0]!.market!, observedAt: "2027-10-24T15:00:00.000Z" };
    invalid.causalObservedAt["fixture-1"] = ["2027-10-24T15:00:00.000Z"];
    now = new Date("2027-10-24T14:59:00.000Z");
    const result = await coordinateV8Snapshot(input(store, () => now, async () => invalid));
    expect(result.status).toBe("unavailable");
    expect(await store.loadLatest(input(store, () => now, async () => null).key)).toBeNull();
  });
});
